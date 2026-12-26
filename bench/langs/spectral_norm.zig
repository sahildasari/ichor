// Same arithmetic as ../spectral_norm.ic.
const std = @import("std");
const n = 2000;

fn a(i: usize, j: usize) f64 {
    return 1.0 / @as(f64, @floatFromInt((i + j) * (i + j + 1) / 2 + i + 1));
}
fn mulAv(u: []const f64, out: []f64) void {
    for (out, 0..) |*o, i| {
        var sum: f64 = 0;
        for (u, 0..) |x, j| sum += a(i, j) * x;
        o.* = sum;
    }
}
fn mulAtv(u: []const f64, out: []f64) void {
    for (out, 0..) |*o, i| {
        var sum: f64 = 0;
        for (u, 0..) |x, j| sum += a(j, i) * x;
        o.* = sum;
    }
}

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    const gpa = std.heap.smp_allocator;
    const u = try gpa.alloc(f64, n);
    defer gpa.free(u);
    const v = try gpa.alloc(f64, n);
    defer gpa.free(v);
    const tmp = try gpa.alloc(f64, n);
    defer gpa.free(tmp);
    @memset(u, 1);
    for (0..10) |_| {
        mulAv(u, tmp);
        mulAtv(tmp, v);
        mulAv(v, tmp);
        mulAtv(tmp, u);
    }
    var vbv: f64 = 0;
    var vv: f64 = 0;
    for (u, v) |x, y| {
        vbv += x * y;
        vv += y * y;
    }
    try out.print("{d}\n", .{@as(i64, @intFromFloat(@floor(@sqrt(vbv / vv) * 1e9)))});
    try out.flush();
}
