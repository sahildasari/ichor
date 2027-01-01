/** Length of an MP4 from its movie header, as "1 min 19 s". */
export function duration(b) {
  const at = b.indexOf('mvhd') + 4
  const long = b[at] === 1
  const s = long ? Number(b.readBigUInt64BE(at + 24)) / b.readUInt32BE(at + 20) : b.readUInt32BE(at + 16) / b.readUInt32BE(at + 12)
  const rounded = Math.round(s)
  return `${Math.floor(rounded / 60)} min ${rounded % 60} s`
}
