// Same trees as ../binary_trees.ic: one allocation per node, each freed.
const std = @import("std");
const gpa = std.heap.smp_allocator;

const Tree = struct {
    left: ?*Tree,
    right: ?*Tree,

    fn build(depth: u32) !*Tree {
        const t = try gpa.create(Tree);
        t.* = if (depth == 0) .{ .left = null, .right = null } else .{ .left = try build(depth - 1), .right = try build(depth - 1) };
        return t;
    }
    fn count(t: *const Tree) u64 {
        const l = t.left orelse return 1;
        return 1 + l.count() + t.right.?.count();
    }
    fn free(t: *Tree) void {
        if (t.left) |l| l.free();
        if (t.right) |r| r.free();
        gpa.destroy(t);
    }
};

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    const lo = 4;
    const hi = 16;
    const stretch = try Tree.build(hi + 1);
    try out.print("{d} {d}\n", .{ hi + 1, stretch.count() });
    stretch.free();
    const long_lived = try Tree.build(hi);
    var depth: u32 = lo;
    while (depth <= hi) : (depth += 2) {
        const iterations = @as(u64, 1) << @intCast(hi - depth + lo);
        var total: u64 = 0;
        for (0..iterations) |_| {
            const t = try Tree.build(depth);
            total += t.count();
            t.free();
        }
        try out.print("{d} {d} {d}\n", .{ iterations, depth, total });
    }
    try out.print("{d} {d}\n", .{ hi, long_lived.count() });
    long_lived.free();
    try out.flush();
}
