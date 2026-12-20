const std = @import("std");
const colors = @import("../color.zig");
const downsample = @import("../downsample.zig");
const Grid = @import("../Grid.zig");
const pixel = @import("../pixel.zig");

pub fn render(allocator: std.mem.Allocator, workspace: *pixel.Workspace, samples: []u32, grid: Grid, options: pixel.Options, table: []colors.RGBA, indices: ?[]u8) !pixel.ColorCount {
    const count = try std.math.mul(usize, grid.columns, grid.rows);
    if (count > samples.len) return error.BadSize;
    const output = samples[0..count];
    if (samples.len != count) try downsample.reduce(allocator, &workspace.guide_rows, samples, output, grid.columns, .pixel);

    // After reduction, the browser reuses the rest of the sample buffer for indices.
    const rgba: []colors.RGBA = @ptrCast(output);
    return pixel.render(allocator, workspace, rgba, grid.columns, options, table, &.{ .rgba = rgba, .indices = indices });
}
