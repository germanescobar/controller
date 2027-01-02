export function fileNameError(name: unknown, type: "file" | "directory" = "file"): string | null {
  const noun = type === "directory" ? "folder" : "file";
  if (typeof name !== "string" || !name.trim()) return `Enter a ${noun} name.`;
  if (name === "." || name === ".." || /[/\\\x00-\x1f]/.test(name)) {
    return `Enter a ${noun} name without a path or control characters.`;
  }
  if (name !== name.trim()) return "Remove leading or trailing spaces.";
  if (name.toLowerCase() === ".git") return "Git metadata cannot be changed here.";
  return null;
}
