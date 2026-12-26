// Same word stream as ../word_count.ic, counted in std.StringHashMap (Wyhash).
const std = @import("std");
const gpa = std.heap.smp_allocator;

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    const words = 3_000_000;
    const vocab = 200_000;
    var counts: std.StringHashMap(u64) = .init(gpa);
    defer {
        var it = counts.keyIterator();
        while (it.next()) |k| gpa.free(k.*);
        counts.deinit();
    }
    var state: u64 = 2463534242;
    var word: [16]u8 = undefined;
    for (0..words) |_| {
        state = state *% 6364136223846793005 +% 1442695040888963407;
        const x = (state >> 33) % vocab;
        var k = x * x / vocab;
        var len: usize = 0;
        while (true) {
            word[len] = 'a' + @as(u8, @intCast(k % 26));
            len += 1;
            k /= 26;
            if (k == 0) break;
        }
        const e = try counts.getOrPut(word[0..len]);
        if (e.found_existing) {
            e.value_ptr.* += 1;
        } else { // the key is copied on first sight only
            e.key_ptr.* = try gpa.dupe(u8, word[0..len]);
            e.value_ptr.* = 1;
        }
    }
    var most: u64 = 0;
    var squares: u64 = 0;
    var it = counts.valueIterator();
    while (it.next()) |c| {
        most = @max(most, c.*);
        squares += c.* * c.*;
    }
    try out.print("{d}\n{d}\n{d}\n", .{ counts.count(), most, squares });
    try out.flush();
}
