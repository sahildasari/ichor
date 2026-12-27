// Stands in for src/files.ts in the browser: the files are texts in memory. Paths are absolute
// or relative to `cwd`. tests/browser.mjs holds this and the real one to the same behaviour.

let disk = new Map(), cwd = '/'

/** From here on the disk holds exactly these files: absolute path to text. */
export function setDisk(files, dir = '/') {
  disk = files
  cwd = dir
}

export const join = (...parts) => {
  const out = []
  const path = parts.filter(Boolean).join('/')
  for (const p of path.split('/')) {
    if (p === '..' && out.length && out.at(-1) !== '..') out.pop()
    else if (p !== '' && p !== '.') out.push(p)
  }
  return (path[0] === '/' ? '/' : '') + out.join('/')
}
export const dirname = path => path.slice(0, path.lastIndexOf('/')) || (path[0] === '/' ? '/' : '.')
export const absolute = path => path[0] === '/' ? join(path) : join(cwd, path)
export const isFile = path => disk.has(absolute(path))
export const exists = isFile
export function realPath(path) {
  if (!isFile(path)) throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
  return absolute(path)
}
export function shownPath(path) {
  const below = cwd === '/' ? '/' : cwd + '/'
  return path.startsWith(below) ? path.slice(below.length) : path
}
export const readSourceText = path => disk.get(realPath(path))
