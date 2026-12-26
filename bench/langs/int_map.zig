// Same operations as ../int_map.ic on std.AutoHashMap (Wyhash).
const std = @import("std");

fn rng(s: *u64) u64 {
    s.* = s.* *% 6364136223846793005 +% 1442695040888963407;
    return s.* >> 33;
}

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    var s: u64 = 42;
    var m: std.AutoHashMap(u64, u64) = .init(std.heap.smp_allocator);
    defer m.deinit();
    for (0..3_000_000) |_| {
        const e = try m.getOrPut(rng(&s) % 500_000);
        if (!e.found_existing) e.value_ptr.* = 0;
        e.value_ptr.* += 1;
    }
    var hits: u64 = 0;
    for (0..3_000_000) |_| hits += m.get(rng(&s) % 1_000_000) orelse 0;
    var mix: u64 = 0;
    for (0..10) |_| {
        var it = m.iterator();
        while (it.next()) |e| mix +%= e.key_ptr.* * e.value_ptr.*;
    }
    var gone: u64 = 0;
    for (0..1_000_000) |_| {
        if (m.remove(rng(&s) % 500_000)) gone += 1;
    }
    try out.print("{d}\n{d}\n{d}\n{d}\n", .{ hits, mix, gone, m.count() });
    try out.flush();
}
