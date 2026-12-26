// Same as ../stations.ic: a buffered reader and std.StringHashMap (Wyhash).
const std = @import("std");
const gpa = std.heap.smp_allocator;
const Stats = struct { low: i64, sum: i64, high: i64, count: u64 };

fn tenths(s: []const u8) i64 {
    var n: i64 = 0;
    for (s) |b| {
        if (b >= '0' and b <= '9') n = n * 10 + (b - '0');
    }
    return if (s[0] == '-') -n else n;
}
fn before(_: void, a: []const u8, b: []const u8) bool {
    return std.mem.lessThan(u8, a, b);
}

pub fn main(init: std.process.Init) !void {
    var in_buffer: [65536]u8 = undefined;
    var in_file: std.Io.File.Reader = .init(.stdin(), init.io, &in_buffer);
    var out_buffer: [4096]u8 = undefined;
    var out_file: std.Io.File.Writer = .init(.stdout(), init.io, &out_buffer);
    const out = &out_file.interface;
    var stations: std.StringHashMap(Stats) = .init(gpa);
    while (try in_file.interface.takeDelimiter('\n')) |line| {
        const sep = std.mem.indexOfScalar(u8, line, ';').?;
        const t = tenths(line[sep + 1 ..]);
        const e = try stations.getOrPut(line[0..sep]);
        if (!e.found_existing) {
            e.key_ptr.* = try gpa.dupe(u8, line[0..sep]);
            e.value_ptr.* = .{ .low = t, .sum = 0, .high = t, .count = 0 };
        }
        const s = e.value_ptr;
        s.low = @min(s.low, t);
        s.high = @max(s.high, t);
        s.sum += t;
        s.count += 1;
    }
    var names: std.ArrayList([]const u8) = .empty;
    var it = stations.keyIterator();
    while (it.next()) |k| try names.append(gpa, k.*);
    std.mem.sort([]const u8, names.items, {}, before);
    for (names.items) |name| {
        const s = stations.get(name).?;
        try out.print("{s} {d} {d} {d} {d}\n", .{ name, s.low, s.sum, s.high, s.count });
    }
    try out.flush();
}
