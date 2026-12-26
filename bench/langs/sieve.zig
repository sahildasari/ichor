// Same sieve as ../sieve.ic, one byte per number.
const std = @import("std");
const gpa = std.heap.smp_allocator;

fn sieve(limit: usize) !struct { u64, u64 } {
    const composite = try gpa.alloc(bool, limit + 1);
    defer gpa.free(composite);
    @memset(composite, false);
    var count: u64 = 0;
    var sum: u64 = 0;
    for (2..limit + 1) |i| {
        if (composite[i]) continue;
        count += 1;
        sum += i;
        var j = i * i;
        while (j <= limit) : (j += i) composite[j] = true;
    }
    return .{ count, sum };
}

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    var count: u64 = 0;
    var sum: u64 = 0;
    var rounds: u64 = 0;
    while (rounds < 10) : (rounds += 1) count, sum = try sieve(10_000_000);
    try out.print("{d}\n{d}\n{d}\n", .{ count, sum, rounds });
    try out.flush();
}
