const std = @import("std");
const Grid = @This();

columns: u32,
rows: u32,

pub fn fitImage(bounds: Grid, image_width: u32, image_height: u32, aspect: f32) Grid {
    const ratio = aspect * @as(f32, @floatFromInt(image_height)) / @as(f32, @floatFromInt(image_width));
    const width = @min(@as(f32, @floatFromInt(bounds.columns)), @as(f32, @floatFromInt(bounds.rows)) / ratio);
    return .{
        .columns = @intCast(@max(1, @min(bounds.columns, @as(u64, @round(width))))),
        .rows = @intCast(@max(1, @min(bounds.rows, @as(u64, @round(width * ratio))))),
    };
}

pub fn maxColumns(width: u32, height: u32, step: u32) u32 {
    const ratio = @as(f64, @floatFromInt(height)) / @as(f64, @floatFromInt(width));
    const cell: f64 = @floatFromInt(step);
    const capacity = @min(131072, 32000000 / (cell * cell * 2));
    const by_area = (@sqrt(1 + 8 * ratio * capacity) - 1) / (2 * ratio);
    const max_rows = @floor(16384 / (2 * cell));
    const height_limit = (2 * max_rows + 1) / ratio;
    return @trunc(@max(1, @min(16384 / cell, @ceil(height_limit) - 1, by_area)));
}

pub fn fitText(width: u32, height: u32, columns: u32, limit: u32) Grid {
    std.debug.assert(width != 0 and height != 0 and columns != 0);
    const budget: u64 = if (limit == 0) std.math.maxInt(u32) else limit;
    var lo: u32 = 1;
    var hi = columns;
    // A single column may still exceed the character budget.
    var result: Grid = .{ .columns = 1, .rows = @intCast((budget + 1) / 2) };
    while (lo <= hi) {
        const mid = lo + (hi - lo) / 2;
        const rows = @max(1, (@as(u64, height) * mid + width) / (2 * @as(u64, width)));
        if (rows <= (budget + 1) / (@as(u64, mid) + 1)) {
            result = .{ .columns = mid, .rows = @intCast(rows) };
            if (mid == hi) break;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return result;
}

test "limits include internal newlines and preserve the whole composition" {
    try std.testing.expectEqual(Grid{ .columns = 32, .rows = 15 }, Grid.fitText(358, 336, 32, 494));
    try std.testing.expectEqual(Grid{ .columns = 20, .rows = 6 }, Grid.fitText(1280, 720, 20, 0));
    for (1..800) |limit| {
        const grid = Grid.fitText(358, 336, 40, @intCast(limit));
        try std.testing.expect(grid.columns <= 40 and grid.rows >= 1);
        try std.testing.expect((grid.columns + 1) * grid.rows - 1 <= limit);
        if (grid.columns < 40) {
            const wider = Grid.fitText(358, 336, @intCast(grid.columns + 1), 0);
            try std.testing.expect((wider.columns + 1) * wider.rows - 1 > limit);
        }
    }
    try std.testing.expectEqual(Grid{ .columns = 1, .rows = 1 }, Grid.fitText(1, 5000, 32, 1));
}
