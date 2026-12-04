export function fileTitle(stem: string, id: string): string {
  const bare = stem.replace(/^P\d+-\d+-/, "");
  const rest = bare.toLowerCase().startsWith(id.toLowerCase()) ? bare.slice(id.length) : bare;
  return rest.replace(/[-_\s]+/g, " ").trim() || stem;
}
