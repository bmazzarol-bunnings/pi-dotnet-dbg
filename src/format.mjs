// Shared formatting for debug session output (used by the pi extension and the CLI).

export function formatStack(frames) {
  return frames.map((f) => `#${f.index} ${f.name}  ${f.file}:${f.line}  [frame=${f.frameId}]`).join("\n");
}

export function formatScopes(scopes) {
  return scopes
    .map((sc) => `-- ${sc.scope} --\n${sc.variables.join("\n") || "(none)"}`)
    .join("\n");
}
