#!/usr/bin/env node
/**
 * 将 lockfile 校验通过的运行时动态依赖（ws / tsx / prisma 及其传递依赖）
 * 从 builder 阶段的 node_modules 复制到独立的 runtime-deps/node_modules 目录，
 * 避免在 runner 阶段以 root 联网执行无锁文件的 `npm install`。
 */
import fs from "node:fs";
import path from "node:path";

const ROOT_PACKAGES = ["ws", "tsx", "prisma"];
const SOURCE_NODE_MODULES = path.resolve("node_modules");
const TARGET_NODE_MODULES = path.resolve("runtime-deps/node_modules");

const visited = new Set();

function resolvePackageDir(pkgName, fromDir) {
  let currentDir = fromDir;
  while (true) {
    const candidate = path.join(currentDir, "node_modules", ...pkgName.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }

  const rootCandidate = path.join(SOURCE_NODE_MODULES, ...pkgName.split("/"));
  if (fs.existsSync(path.join(rootCandidate, "package.json"))) {
    return rootCandidate;
  }
  return null;
}

function copyPackageRecursive(pkgName, fromDir = process.cwd()) {
  const srcDir = resolvePackageDir(pkgName, fromDir);
  if (!srcDir) {
    return;
  }

  const relFromNodeModules = path.relative(SOURCE_NODE_MODULES, srcDir);
  if (relFromNodeModules.startsWith("..") || path.isAbsolute(relFromNodeModules)) {
    return;
  }

  if (visited.has(relFromNodeModules)) {
    return;
  }
  visited.add(relFromNodeModules);

  const destDir = path.join(TARGET_NODE_MODULES, relFromNodeModules);
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true, dereference: false });

  const pkgJsonPath = path.join(srcDir, "package.json");
  let pkgJson;
  try {
    pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  } catch {
    return;
  }

  const depNames = [
    ...Object.keys(pkgJson.dependencies || {}),
    ...Object.keys(pkgJson.optionalDependencies || {}),
  ];

  for (const dep of depNames) {
    copyPackageRecursive(dep, srcDir);
  }
}

fs.rmSync(TARGET_NODE_MODULES, { recursive: true, force: true });
fs.mkdirSync(TARGET_NODE_MODULES, { recursive: true });

for (const rootPkg of ROOT_PACKAGES) {
  copyPackageRecursive(rootPkg);
}

// 复制需要的 .bin 入口（prisma / tsx）
const srcBinDir = path.join(SOURCE_NODE_MODULES, ".bin");
const targetBinDir = path.join(TARGET_NODE_MODULES, ".bin");
if (fs.existsSync(srcBinDir)) {
  fs.mkdirSync(targetBinDir, { recursive: true });
  for (const binName of ["prisma", "tsx"]) {
    const srcBin = path.join(srcBinDir, binName);
    if (fs.existsSync(srcBin)) {
      fs.cpSync(srcBin, path.join(targetBinDir, binName), { dereference: false });
    }
  }
}

console.info(`[copy-runtime-deps] Copied ${visited.size} lockfile-verified packages.`);
