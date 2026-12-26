// Same text and the same passes as ../text.ic.
const std = @import("std");
const gpa = std.heap.smp_allocator;

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    var text: std.ArrayList(u8) = .empty;
    defer text.deinit(gpa);
    var s: u64 = 7;
    for (0..400_000) |i| {
        s = s *% 6364136223846793005 +% 1442695040888963407;
        try text.print(gpa, "{d},item{d},{d}\n", .{ i, s >> 50, s >> 40 });
    }
    var sum: u64 = 0;
    var longest: usize = 0;
    var sevens: u64 = 0;
    for (0..5) |_| {
        var lines = std.mem.splitScalar(u8, text.items, '\n');
        while (lines.next()) |line| {
            if (line.len == 0) continue; // after the last line end
            var fields = std.mem.splitScalar(u8, line, ',');
            _ = fields.next().?;
            const name = fields.next().?;
            sum += try std.fmt.parseInt(u64, fields.next().?, 10);
            longest = @max(longest, name.len);
        }
        for (text.items) |b| {
            if (b == '7') sevens += 1;
        }
    }
    try out.print("{d}\n{d}\n{d}\n{d}\n", .{ text.items.len, sum, longest, sevens });
    try out.flush();
}
