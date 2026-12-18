import os
import shlex
import sys
import io
import tarfile
import tempfile
import time

if sys.stdout.encoding and sys.stdout.encoding.lower() != 'utf-8':
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')

import paramiko
from dotenv import load_dotenv
from scp import SCPClient

ENV_FILE = ".env"
DEPLOY_ENV_FILE = ".env.deploy"

# 优先加载本地专用部署配置 .env.deploy（绝不上传至远端），再加载应用配置 .env
if os.path.exists(DEPLOY_ENV_FILE):
    load_dotenv(DEPLOY_ENV_FILE, override=False)
load_dotenv(ENV_FILE, override=False)

REMOTE_DEPLOY_DIR = os.getenv("DEPLOY_REMOTE_DIR", "videocms-deploy")
SOURCE_TAR = "videocms_source.tar.gz"
COMPOSE_PROJECT = "videocms"
APP_SERVICE = "app"
APP_CONTAINER = "videocms_app"
HEALTH_TIMEOUT_SECONDS = 180
HEALTH_POLL_INTERVAL_SECONDS = 5

# 这些键属于本地部署控制凭据，严禁同步上传到远端服务器 .env
LOCAL_ONLY_ENV_PREFIXES = ("DEPLOY_",)
LOCAL_ONLY_ENV_KEYS = {"DEPLOY_SERVER_IP", "DEPLOY_SERVER_USER", "DEPLOY_SERVER_PASS", "DEPLOY_SSH_KEY_PATH", "DEPLOY_SSH_KEY_PASSPHRASE", "DEPLOY_ALLOW_UNKNOWN_HOST", "DEPLOY_REMOTE_DIR", "DEPLOY_RUN_SEED"}

REQUIRED_ENV_VARS = (
    "DEPLOY_SERVER_IP",
    "DEPLOY_SERVER_USER",
    "JWT_PRIVATE_KEY",
    "JWT_PUBLIC_KEY",
    "POSTGRES_USER",
    "POSTGRES_PASSWORD",
    "POSTGRES_DB",
    "DATABASE_URL",
    "REDIS_URL",
)

EXCLUDE_DIRS = {
    ".git",
    ".next",
    ".gemini",
    ".vscode",
    "backups",
    "node_modules",
    "prisma/migrations/node_modules",
    "test-results",
    "runtime-deps",
    "runtime-src",
}
EXCLUDE_FILES = {
    ENV_FILE,
    DEPLOY_ENV_FILE,
    SOURCE_TAR,
    ".DS_Store",
    ".env.example",
    ".env.local",
    "deploy.py",
    "test-output.txt",
    "test_connection.py",
}
EXCLUDE_SUFFIXES = (".tsbuildinfo", ".pem", ".key", ".p12", ".pfx", ".crt")


class DeploymentError(RuntimeError):
    """Raised when the deployment flow cannot continue safely."""


def print_step(message):
    print(f"\n[\033[1;34mSTEP\033[0m] {message}")


def print_success(message):
    print(f"[\033[1;32mSUCCESS\033[0m] {message}")


def print_error(message):
    print(f"[\033[1;31mERROR\033[0m] {message}")


def progress_callback(filename, size, sent):
    if size <= 0:
        return
    percentage = float(sent) / float(size) * 100
    sys.stdout.write(f"  > Uploading {filename}: {percentage:.1f}%\r")
    sys.stdout.flush()


def validate_environment(env=None, env_file_path=ENV_FILE):
    env = os.environ if env is None else env
    if not os.path.exists(env_file_path):
        raise DeploymentError(f"Missing required file: {env_file_path}")

    missing_vars = []
    for name in REQUIRED_ENV_VARS:
        value = env.get(name, "")
        if not str(value).strip():
            missing_vars.append(name)

    if missing_vars:
        raise DeploymentError(
            "Missing required environment variables: " + ", ".join(missing_vars)
        )

    server_user = env["DEPLOY_SERVER_USER"].strip()
    ssh_key_path = env.get("DEPLOY_SSH_KEY_PATH", "").strip()
    if ssh_key_path:
        ssh_key_path = os.path.expanduser(ssh_key_path)

    if server_user == "root":
        print_step("WARNING: Deploying as root user is generally not recommended.")
    if ssh_key_path and not os.path.exists(ssh_key_path):
        print_step(f"WARNING: SSH key file not found: {ssh_key_path}. Will use password auth.")

    allow_unknown_host = (
        env.get("DEPLOY_ALLOW_UNKNOWN_HOST", "").strip().lower() == "true"
    )
    run_seed = env.get("DEPLOY_RUN_SEED", "").strip().lower() == "true"
    server_pass = env.get("DEPLOY_SERVER_PASS", "").strip() or None
    resolved_key_path = (
        ssh_key_path if ssh_key_path and os.path.exists(ssh_key_path) else None
    )

    if server_pass and not resolved_key_path:
        print_step(
            "WARNING: Using SSH password authentication. Prefer DEPLOY_SSH_KEY_PATH or SSH Agent in .env.deploy."
        )

    return {
        "server_ip": env["DEPLOY_SERVER_IP"].strip(),
        "server_user": server_user,
        "server_pass": server_pass,
        "ssh_key_path": resolved_key_path,
        "ssh_key_passphrase": env.get("DEPLOY_SSH_KEY_PASSPHRASE", "").strip() or None,
        "allow_unknown_host": allow_unknown_host,
        "run_seed": run_seed,
    }


def sanitize_env_file_for_remote(env_file_path, *, include_admin_password=False):
    """
    从本地 .env 中剔除部署凭据（DEPLOY_*）及非必需的初始明文密码（ADMIN_PASSWORD），
    返回经过脱敏的临时文件路径（权限 0600），调用方需负责清理。
    """
    sanitized_lines = []
    stripped_keys = []

    with open(env_file_path, "r", encoding="utf-8") as src:
        for raw_line in src:
            stripped = raw_line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                sanitized_lines.append(raw_line)
                continue

            key = stripped.split("=", 1)[0].strip()
            if key.startswith("export "):
                key = key[len("export "):].strip()

            is_local_only = key in LOCAL_ONLY_ENV_KEYS or any(
                key.startswith(prefix) for prefix in LOCAL_ONLY_ENV_PREFIXES
            )
            is_seed_only = (key == "ADMIN_PASSWORD") and not include_admin_password

            if is_local_only or is_seed_only:
                stripped_keys.append(key)
                continue

            sanitized_lines.append(raw_line)

    fd, tmp_path = tempfile.mkstemp(prefix="videocms_remote_env_", suffix=".env")
    try:
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as dst:
            dst.writelines(sanitized_lines)
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    return tmp_path, stripped_keys


def should_exclude_tarinfo(tarinfo):
    normalized_name = tarinfo.name.replace("\\", "/")
    parts = [part for part in normalized_name.split("/") if part not in ("", ".")]
    if not parts:
        return False

    basename = parts[-1]
    if basename in EXCLUDE_FILES or basename in EXCLUDE_DIRS:
        return True
    # 排除全部 .env* 变体（如 .env.production / .env.staging / .env.deploy / .env.bak）
    if basename == ".env" or basename.startswith(".env."):
        return True
    if basename.lower().endswith(EXCLUDE_SUFFIXES):
        return True
    if any(part in EXCLUDE_DIRS for part in parts):
        return True
    return False


def make_tarfile(output_filename, source_dir):
    print_step(f"Packing source into {output_filename}...")

    def exclude_function(tarinfo):
        if should_exclude_tarinfo(tarinfo):
            return None
        return tarinfo

    with tarfile.open(output_filename, "w:gz") as tar:
        tar.add(source_dir, arcname=".", filter=exclude_function)

    size_mb = os.path.getsize(output_filename) / (1024 * 1024)
    print_success(f"Source package created ({size_mb:.2f} MB)")


def run_remote_command(ssh, command, *, description=None, stream=False, check=True):
    if description:
        print_step(description)

    stdin, stdout, stderr = ssh.exec_command(command, get_pty=stream)
    del stdin

    if stream:
        output_chunks = []
        for line in iter(stdout.readline, ""):
            if not line:
                break
            print(line, end="")
            output_chunks.append(line)
        exit_status = stdout.channel.recv_exit_status()
        output_text = "".join(output_chunks)
        error_text = ""
    else:
        output_text = stdout.read().decode("utf-8", errors="replace")
        error_text = stderr.read().decode("utf-8", errors="replace")
        exit_status = stdout.channel.recv_exit_status()

        if output_text:
            print(output_text, end="" if output_text.endswith("\n") else "\n")
        if error_text:
            print(error_text, end="" if error_text.endswith("\n") else "\n")

    if check and exit_status != 0:
        raise DeploymentError(
            f"Remote command failed with exit code {exit_status}: {command}"
        )

    return exit_status, output_text, error_text


def capture_remote_command(ssh, command, *, check=True):
    stdin, stdout, stderr = ssh.exec_command(command)
    del stdin

    output_text = stdout.read().decode("utf-8", errors="replace")
    error_text = stderr.read().decode("utf-8", errors="replace")
    exit_status = stdout.channel.recv_exit_status()

    if check and exit_status != 0:
        raise DeploymentError(
            f"Remote command failed with exit code {exit_status}: {command}"
        )

    return exit_status, output_text, error_text


def cd_remote(command):
    return f"cd {shlex.quote(REMOTE_DEPLOY_DIR)} && {command}"


def wait_for_app_health(ssh):
    print_step(
        f"Waiting for {APP_CONTAINER} to become healthy "
        f"(timeout: {HEALTH_TIMEOUT_SECONDS}s)..."
    )
    deadline = time.time() + HEALTH_TIMEOUT_SECONDS
    last_status = None
    inspect_command = (
        "docker inspect --format "
        "'{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "
        f"{shlex.quote(APP_CONTAINER)}"
    )

    while time.time() < deadline:
        exit_status, output_text, _ = capture_remote_command(
            ssh, inspect_command, check=False
        )
        status = output_text.strip() if exit_status == 0 else "missing"

        if status != last_status:
            print(f"  > Container status: {status}")
            last_status = status

        if status == "healthy":
            print_success(f"{APP_CONTAINER} is healthy")
            return

        if status in {"dead", "exited", "unhealthy"}:
            raise DeploymentError(f"{APP_CONTAINER} became {status}")

        time.sleep(HEALTH_POLL_INTERVAL_SECONDS)

    final_status = last_status or "unknown"
    raise DeploymentError(
        f"Timed out after {HEALTH_TIMEOUT_SECONDS}s waiting for {APP_CONTAINER} "
        f"(last status: {final_status})"
    )


def dump_remote_diagnostics(ssh):
    try:
        print_step("Remote container status")
        _, output_text, error_text = capture_remote_command(
            ssh, cd_remote(f"docker compose -p {COMPOSE_PROJECT} ps"), check=False
        )
        if output_text:
            print(output_text, end="" if output_text.endswith("\n") else "\n")
        if error_text:
            print(error_text, end="" if error_text.endswith("\n") else "\n")

        print_step("Recent app logs")
        _, output_text, error_text = capture_remote_command(
            ssh,
            cd_remote(f"docker compose -p {COMPOSE_PROJECT} logs --tail=100 {APP_SERVICE}"),
            check=False,
        )
        if output_text:
            print(output_text, end="" if output_text.endswith("\n") else "\n")
        if error_text:
            print(error_text, end="" if error_text.endswith("\n") else "\n")
    except Exception as exc:  # pragma: no cover - defensive diagnostics path
        print_error(f"Unable to collect remote diagnostics: {exc}")


def main():
    start_time = time.time()
    ssh = None
    server_ip = None
    stack_started = False
    deployment_succeeded = False
    sanitized_env_path = None

    try:
        config = validate_environment()
        server_ip = config["server_ip"]

        sanitized_env_path, stripped_keys = sanitize_env_file_for_remote(
            ENV_FILE,
            include_admin_password=config["run_seed"],
        )
        if stripped_keys:
            print_step(
                "Stripped local-only keys before remote upload: "
                + ", ".join(sorted(set(stripped_keys)))
            )

        make_tarfile(SOURCE_TAR, ".")

        print_step(f"Connecting to {server_ip} via SSH...")
        ssh = paramiko.SSHClient()
        ssh.load_system_host_keys()
        if config["allow_unknown_host"]:
            print_step(
                "WARNING: DEPLOY_ALLOW_UNKNOWN_HOST=true. Unknown SSH host keys will be auto-trusted."
            )
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        else:
            ssh.set_missing_host_key_policy(paramiko.RejectPolicy())
        ssh.connect(
            server_ip,
            username=config["server_user"],
            password=config["server_pass"],
            key_filename=config["ssh_key_path"],
            passphrase=config["ssh_key_passphrase"],
            allow_agent=True,
            look_for_keys=True,
            timeout=30,
            banner_timeout=60,
            auth_timeout=60,
        )
        # 防止 Next.js 漫长无输出的编译过程触发 NAT 空闲超时（通常为 300 秒）
        ssh.get_transport().set_keepalive(30)
        print_success("SSH connection established")

        run_remote_command(
            ssh,
            f"umask 077 && mkdir -p {shlex.quote(REMOTE_DEPLOY_DIR)} && "
            f"chmod 700 {shlex.quote(REMOTE_DEPLOY_DIR)} && "
            f"touch {shlex.quote(REMOTE_DEPLOY_DIR)}/.env && "
            f"chmod 600 {shlex.quote(REMOTE_DEPLOY_DIR)}/.env",
            description="Preparing remote deployment directory with restricted permissions...",
        )

        with SCPClient(ssh.get_transport(), progress=progress_callback) as scp:
            print_step("Uploading deployment bundle...")
            scp.put(SOURCE_TAR, remote_path=REMOTE_DEPLOY_DIR)
            scp.put(sanitized_env_path, remote_path=f"{REMOTE_DEPLOY_DIR}/.env")
            print("\n  > Synced sanitized .env")
            print_success("Upload completed")

        run_remote_command(
            ssh,
            cd_remote("chmod 600 .env"),
            description="Enforcing 0600 permissions on remote .env...",
        )

        # 清理远端旧源码，避免上次残留的文件污染本次构建
        run_remote_command(
            ssh,
            cd_remote(
                "find . -maxdepth 1 "
                "! -name 'docker-compose.yml' "
                "! -name '.env' "
                f"! -name {shlex.quote(SOURCE_TAR)} "
                "! -name '.' "
                "-exec rm -rf {} +"
            ),
            description="Cleaning stale files from previous deployment...",
        )
        run_remote_command(
            ssh,
            cd_remote(f"tar -xzf {shlex.quote(SOURCE_TAR)}"),
            description="Extracting uploaded source...",
        )
        # [增量更新优化] 移除了 build 前的 down 操作，以实现无停机部署 (Zero-Downtime)
        run_remote_command(
            ssh,
            cd_remote(
                "export DOCKER_BUILDKIT=1 && "
                f"docker compose -p {COMPOSE_PROJECT} build --progress=plain {APP_SERVICE}"
            ),
            description="[Zero-Downtime Pre-build] Building new app image while service is still running...",
            stream=True,
        )
        # [增量更新优化] 移除了启动前的 down 操作，docker compose up -d 会自动平滑替换
        run_remote_command(
            ssh,
            cd_remote(
                "docker builder prune -f && "
                f"docker rmi -f $(docker images -q {COMPOSE_PROJECT}-* --filter 'dangling=true' 2>/dev/null) 2>/dev/null || true"
            ),
            description="[Cleanup] Pruning build cache and dangling images...",
        )
        run_remote_command(
            ssh,
            cd_remote(f"docker compose -p {COMPOSE_PROJECT} up -d"),
            description="[Switch] Starting new containers with latest images...",
        )
        stack_started = True

        run_remote_command(
            ssh,
            cd_remote("docker image prune -f"),
            description="Pruning dangling images...",
        )
        run_remote_command(
            ssh,
            cd_remote(
                "find . -maxdepth 1 "
                "! -name 'docker-compose.yml' "
                "! -name '.env' "
                "! -name '.' "
                "-exec rm -rf {} +"
            ),
            description="Cleaning remote source directory...",
        )

        wait_for_app_health(ssh)

        if config["run_seed"]:
            run_remote_command(
                ssh,
                cd_remote(
                    f"docker compose -p {COMPOSE_PROJECT} exec -T {APP_SERVICE} npx prisma db seed"
                ),
                description="Running database seed (DEPLOY_RUN_SEED=true)...",
                stream=True,
            )
        else:
            print_step(
                "Skipping database seed (set DEPLOY_RUN_SEED=true on initial setup if needed)."
            )
        print_success("Remote deployment completed")

        run_remote_command(
            ssh,
            cd_remote(f"docker compose -p {COMPOSE_PROJECT} ps"),
            description="Current container status",
        )

        deployment_succeeded = True
        return 0
    except DeploymentError as exc:
        print_error(str(exc))
        if ssh is not None and stack_started:
            dump_remote_diagnostics(ssh)
        return 1
    except Exception as exc:  # pragma: no cover - top-level safety net
        print_error(f"Unexpected error: {exc}")
        if ssh is not None and stack_started:
            dump_remote_diagnostics(ssh)
        return 1
    finally:
        if ssh is not None:
            ssh.close()
        if sanitized_env_path and os.path.exists(sanitized_env_path):
            os.remove(sanitized_env_path)
        if os.path.exists(SOURCE_TAR):
            os.remove(SOURCE_TAR)
            print_success("Removed local temporary source archive")

        elapsed_seconds = int(time.time() - start_time)
        print(f"\n\033[1;32mFinished in {elapsed_seconds}s\033[0m")
        if deployment_succeeded and server_ip:
            print(f"App URL: http://{server_ip}:3001")


if __name__ == "__main__":
    raise SystemExit(main())
