/**
 * Reads the current commit of a git working tree without the git binary.
 * Handles detached HEAD, loose refs, packed refs and worktree `.git` files.
 */
export async function readGitRevision(
  readText: (relPath: string) => Promise<string | null>,
): Promise<string | undefined> {
  let gitDir = ".git";
  const dotGit = await readText(".git");
  if (dotGit && dotGit.startsWith("gitdir:")) {
    // Worktree or submodule: .git is a file pointing elsewhere. Only relative pointers are followed.
    const target = dotGit.slice(7).trim();
    if (target.startsWith("/") || /^[A-Za-z]:/.test(target)) return undefined;
    gitDir = target;
  }
  const head = await readText(`${gitDir}/HEAD`);
  if (!head) return undefined;
  const trimmed = head.trim();
  if (!trimmed.startsWith("ref:")) return /^[0-9a-f]{40}$/.test(trimmed) ? trimmed : undefined;
  const ref = trimmed.slice(4).trim();
  const loose = await readText(`${gitDir}/${ref}`);
  if (loose && /^[0-9a-f]{40}/.test(loose.trim())) return loose.trim().slice(0, 40);
  const packed = await readText(`${gitDir}/packed-refs`);
  if (packed) {
    for (const line of packed.split("\n")) {
      const [sha, name] = line.trim().split(" ");
      if (name === ref && sha && /^[0-9a-f]{40}$/.test(sha)) return sha;
    }
  }
  return undefined;
}
