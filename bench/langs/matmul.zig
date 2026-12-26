// Same product as ../matmul.ic: rows in their own allocations, i-k-j order.
const std = @import("std");
const gpa = std.heap.smp_allocator;
const n = 600;

fn matrix(comptime f: fn (usize, usize) f64) ![][]f64 {
    const rows = try gpa.alloc([]f64, n);
    for (rows, 0..) |*row, i| {
        row.* = try gpa.alloc(f64, n);
        for (row.*, 0..) |*x, j| x.* = f(i, j);
    }
    return rows;
}
fn free(rows: [][]f64) void {
    for (rows) |row| gpa.free(row);
    gpa.free(rows);
}
fn sum(i: usize, j: usize) f64 {
    return @floatFromInt(i + j);
}
fn product(i: usize, j: usize) f64 {
    return @floatFromInt(i * j % 7);
}
fn zero(_: usize, _: usize) f64 {
    return 0;
}

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    const a = try matrix(sum);
    defer free(a);
    const b = try matrix(product);
    defer free(b);
    const c = try matrix(zero);
    defer free(c);
    for (0..3) |_| {
        for (a, c) |ai, ci| {
            for (ai, b) |f, bk| {
                for (ci, bk) |*x, y| x.* += f * y;
            }
        }
    }
    var trace: f64 = 0;
    for (c, 0..) |ci, i| trace += ci[i];
    try out.print("{d}\n", .{@as(i64, @intFromFloat(trace))});
    try out.flush();
}
