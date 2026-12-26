// Same loops as ../fannkuch.ic.
const std = @import("std");
const gpa = std.heap.smp_allocator;

fn fannkuch(n: usize) !struct { i64, i64 } {
    const perm = try gpa.alloc(usize, n);
    defer gpa.free(perm);
    const perm1 = try gpa.alloc(usize, n);
    defer gpa.free(perm1);
    const count = try gpa.alloc(usize, n);
    defer gpa.free(count);
    for (perm1, 0..) |*p, i| p.* = i;
    var checksum: i64 = 0;
    var max_flips: i64 = 0;
    var perm_count: u64 = 0;
    var r = n;
    while (true) : (perm_count += 1) {
        while (r != 1) : (r -= 1) count[r - 1] = r;
        @memcpy(perm, perm1);
        var flips: i64 = 0;
        while (perm[0] != 0) : (flips += 1) std.mem.reverse(usize, perm[0 .. perm[0] + 1]);
        max_flips = @max(max_flips, flips);
        checksum += if (perm_count % 2 == 0) flips else -flips;
        while (true) : (r += 1) {
            if (r == n) return .{ checksum, max_flips };
            const head = perm1[0];
            for (0..r) |i| perm1[i] = perm1[i + 1];
            perm1[r] = head;
            count[r] -= 1;
            if (count[r] > 0) break;
        }
    }
}

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    const checksum, const max_flips = try fannkuch(10);
    try out.print("{d}\n{d}\n", .{ checksum, max_flips });
    try out.flush();
}
