import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileNameError } from "../../shared/file-name.js";

const run = promisify(execFile);

// The worker runs with ASAR disabled. In a package, only use the bundled
// dependency, even if another node_modules exists above the app.
const serverUrl = import.meta.url.replace("/app.asar/", "/app.asar.unpacked/");
const koffiModule = serverUrl === import.meta.url ? "koffi" : "../../../node_modules/koffi";

// Node has no openat/linkat/unlinkat API. A separate process lets us pin a
// directory with chdir without changing the server's cwd. Check the actual
// cwd *after* entering it, then use only single-component relative names.
// A later replacement of the directory path cannot redirect these syscalls.
// Use the bundled runtime and pass data as argv, never as executable code.
export const fileMutationWorker = String.raw`
  const fs = require("node:fs");
  const { parent, method, name, newName, type } = JSON.parse(process.argv[1]);
  const stat = (entry) => fs.lstatSync(entry, { bigint: true });
  function matches(entry, expected) {
    const current = stat(entry);
    return current.dev === expected.dev && current.ino === expected.ino;
  }

  // Descend one component at a time. Verify the directory we actually
  // entered and the parent we return to before touching any children.
  // An interior symlink is unlinked as a leaf, never traversed.
  function removeFolder(entry, source) {
    const parentStat = stat(".");
    if (source.dev !== parentStat.dev) throw new Error("Mount point");
    process.chdir(entry);
    if (!matches(".", source)) throw new Error("Folder changed");
    for (const child of fs.readdirSync(".")) {
      const item = stat(child);
      if (item.isDirectory()) removeFolder(child, item);
      else fs.unlinkSync(child);
    }
    process.chdir("..");
    if (!matches(".", parentStat) || !matches(entry, source)) throw new Error("Folder changed");
    fs.rmdirSync(entry);
  }

  // Both flags make the destination check and rename a single kernel
  // operation. Never fall back to a replace-capable rename.
  function renameExclusive() {
    // ASAR is disabled here. Anchor resolution to the unpacked server,
    // never to the working directory containing the user's files.
    let koffi, libc;
    try {
      const serverRequire = require("node:module").createRequire(${JSON.stringify(serverUrl)});
      koffi = serverRequire(${JSON.stringify(koffiModule)});
      libc = koffi.load(null);
    } catch {
      return "RENAME_UNAVAILABLE";
    }
    let result;
    try {
      if (process.platform === "darwin") {
        const rename = libc.func("int renamex_np(const char *, const char *, unsigned int)");
        result = rename(name, newName, 4); // RENAME_EXCL
      } else if (process.platform === "linux") {
        const rename = libc.func("int renameat2(int, const char *, int, const char *, unsigned int)");
        const AT_FDCWD = -100;
        result = rename(AT_FDCWD, name, AT_FDCWD, newName, 1); // RENAME_NOREPLACE
      } else return "ENOTSUP";
    } catch {
      return "ENOTSUP";
    }
    if (result !== 0) {
      const errno = koffi.errno();
      return require("node:util").getSystemErrorName(-errno);
    }
  }

  function mutate() {
    process.chdir(parent);
    if (process.cwd() !== parent) return "EACCES";
    const folder = type === "directory";
    if (method === "POST") {
      if (folder) fs.mkdirSync(name);
      else fs.writeFileSync(name, "", { flag: "wx" });
      return;
    }
    const source = stat(name);
    if (folder ? !source.isDirectory() : !source.isFile()) {
      return folder ? "NOT_FOLDER" : "NOT_FILE";
    }
    if (method === "PATCH") return renameExclusive();
    if (method !== "DELETE") return "EINVAL";
    if (!folder) {
      fs.unlinkSync(name);
      return;
    }
    try {
      removeFolder(name, source);
    } catch {
      return "PARTIAL_DELETE";
    }
  }
  try {
    process.stdout.write(mutate() || "OK");
  } catch (error) {
    process.stdout.write(error.code || "EIO");
  }
`;

export async function mutateInDirectory(
  parent: string, method: string, name: string, newName: string | undefined, type: "file" | "directory"
) {
  const error = fileNameError(name, type) ?? (method === "PATCH" ? fileNameError(newName, type) : null);
  if (error) throw Object.assign(new Error(error), { code: "EINVAL" });
  const { stdout } = await run(process.execPath, [
    "--input-type=commonjs", "-e", fileMutationWorker, "--",
    JSON.stringify({ parent, method, name, newName, type }),
  ], {
    env: { ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ASAR: "1" },
    timeout: type === "directory" && method === "DELETE" ? 0 : 10_000,
  });
  if (stdout !== "OK") {
    throw Object.assign(new Error("File mutation failed"), { code: stdout });
  }
}
