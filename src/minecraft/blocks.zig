const color = @import("../color.zig");
const std = @import("std");
const matching = @import("matching.zig");

pub const Side = enum(u32) {
    south,
    north,
    east,
    west,
    up,
    down,
};

const Axis = [3]i8;

const View = struct {
    normal: Axis,
    right: Axis,
    down: Axis,
    light: u8,
};

pub fn view(side: Side) View {
    return switch (side) {
        .south => .{ .normal = .{ 0, 0, 1 }, .right = .{ 1, 0, 0 }, .down = .{ 0, -1, 0 }, .light = 8 },
        .north => .{ .normal = .{ 0, 0, -1 }, .right = .{ -1, 0, 0 }, .down = .{ 0, -1, 0 }, .light = 8 },
        .east => .{ .normal = .{ 1, 0, 0 }, .right = .{ 0, 0, -1 }, .down = .{ 0, -1, 0 }, .light = 6 },
        .west => .{ .normal = .{ -1, 0, 0 }, .right = .{ 0, 0, 1 }, .down = .{ 0, -1, 0 }, .light = 6 },
        .up => .{ .normal = .{ 0, 1, 0 }, .right = .{ 1, 0, 0 }, .down = .{ 0, 0, 1 }, .light = 10 },
        .down => .{ .normal = .{ 0, -1, 0 }, .right = .{ 1, 0, 0 }, .down = .{ 0, 0, -1 }, .light = 5 },
    };
}

const Color = @Vector(3, f64);

// Match Canvas ties-to-even rounding.
fn clampedRGBA(rgb: Color, alpha: u8) color.RGBA {
    const floor = @floor(rgb);
    const half: Color = @splat(0.5);
    const rounded = @select(f64, rgb - floor == half, @round(floor * half) * @as(Color, @splat(2)), @round(rgb));
    const bytes: @Vector(3, u8) = @trunc(rounded);
    return .fromChannels(bytes, alpha);
}

pub const Layer = extern struct {
    from: [3]f64,
    to: [3]f64,
    uv: [4]f64,
    rotation: u32,
    tint: u32,
    pixels: [256]u32,

    fn extent(self: *const Layer, axis: Axis) [2]f64 {
        for (0..3) |i| {
            if (axis[i] == 1) return .{ self.from[i], self.to[i] };
            if (axis[i] == -1) return .{ 16 - self.to[i], 16 - self.from[i] };
        }
        unreachable;
    }
    fn textureCoordinate(a: f64, b: f64, t: f64) u4 {
        return @trunc(std.math.clamp(@floor(a + (b - a) * t), 0, 15));
    }

    fn apply(self: *const Layer, side: *const View, target: []u32) void {
        const x = self.extent(side.right);
        const y = self.extent(side.down);
        if (x[1] <= x[0] or y[1] <= y[0]) return;
        const uv = if (std.math.isNan(self.uv[0])) [4]f64{ x[0], y[0], x[1], y[1] } else self.uv;
        const tint_pixel = color.RGBA.fromHex(self.tint);
        const tint = @as(Color, tint_pixel.toRGB()) / @as(Color, @splat(255));
        for (target, 0..) |*dest, i| {
            var u = (@as(f64, @floatFromInt(i % 16)) + 0.5 - x[0]) / (x[1] - x[0]);
            var v = (@as(f64, @floatFromInt(i / 16)) + 0.5 - y[0]) / (y[1] - y[0]);
            if (u < 0 or v < 0 or u >= 1 or v >= 1) continue;
            for (0..self.rotation % 4) |_| {
                const old_u = u;
                u = v;
                v = 1 - old_u;
            }
            const src: color.RGBA = @fromBackingInt(self.pixels[textureCoordinate(uv[0], uv[2], u) + 16 * @as(u8, textureCoordinate(uv[1], uv[3], v))]);
            if (src.alpha == 0) continue;
            if (src.alpha == 255 and self.tint == 0xffffff) {
                dest.* = @backingInt(src);
                continue;
            }
            const alpha = @as(f64, @floatFromInt(src.alpha)) / 255;
            const under: color.RGBA = @fromBackingInt(dest.*);
            const behind = @as(f64, @floatFromInt(under.alpha)) / 255 * (1 - alpha);
            const mixed = (@as(Color, src.toRGB()) * @as(Color, @splat(alpha)) * tint + @as(Color, under.toRGB()) * @as(Color, @splat(behind))) / @as(Color, @splat(alpha + behind));
            dest.* = @backingInt(clampedRGBA(mixed, @round((alpha + behind) * 255)));
        }
    }
};

pub fn compose(side: Side, layers: []const Layer, order: []u32, output: []u32) void {
    const basis = view(side);
    @memset(output, 0);
    // Most faces contain too few layers to justify more than insertion sort.
    for (layers, 0..) |*layer, i| {
        const depth = layer.extent(basis.normal)[1];
        var j = i;
        while (j > 0 and layers[order[j - 1]].extent(basis.normal)[1] > depth) : (j -= 1) order[j] = order[j - 1];
        order[j] = @intCast(i);
    }
    for (order) |i| layers[i].apply(&basis, output);
}

pub const Cube = extern struct {
    tiles: [6]u32,
    x: u32,
    y: u32,
    lock: u32,

    fn rotate(self: *const Cube, axis: Axis) Axis {
        var rotated_axis = axis;
        for (0..self.x % 4) |_| {
            const previous = rotated_axis;
            rotated_axis = .{ previous[0], previous[2], -previous[1] };
        }
        for (0..self.y % 4) |_| {
            const previous = rotated_axis;
            rotated_axis = .{ -previous[2], previous[1], previous[0] };
        }
        return rotated_axis;
    }

    fn project(self: *const Cube, basis: *const View, index: u32) Face {
        const Direction = @Vector(3, i8);
        const normal: Direction = basis.normal;
        const screen_right: Direction = basis.right;
        const screen_down: Direction = basis.down;
        for (0..6) |side_index| {
            const local = view(@fromBackingInt(@intCast(side_index)));
            const rotated: Direction = self.rotate(local.normal);
            if (!@reduce(.And, rotated == normal)) continue;
            const right: Direction = if (self.lock != 0) basis.right else self.rotate(local.right);
            const down: Direction = if (self.lock != 0) basis.down else self.rotate(local.down);
            const stride = right + down * @as(Direction, @splat(16));
            const dx: i32 = @reduce(.Add, stride * screen_right);
            const dy: i32 = @reduce(.Add, stride * screen_down);
            const start = 15 * (@max(0, -dx) + @max(0, -dy));
            return .{ .origin = @as(i32, @intCast(self.tiles[side_index] * 256)) + start, .dx = dx, .dy = dy, .source = index };
        }
        unreachable;
    }
};

// WebGPU reads the first three words directly.
pub const Face = extern struct {
    origin: i32,
    dx: i32,
    dy: i32,
    source: u32,

    fn sample(self: *const Face, atlas: []const u32, light: u8, pixels: []u32, patch: []u32) void {
        const shade: Color = @splat(@as(f64, @floatFromInt(light)) / 10);
        var sums: [16][3]f64 = @splat(@splat(0));
        for (pixels, 0..) |*pixel, i| {
            const x: i32 = @intCast(i % 16);
            const y: i32 = @intCast(i / 16);
            const src: color.RGBA = @fromBackingInt(atlas[@intCast(self.origin + self.dx * x + self.dy * y)]);
            const rgb: Color = src.toRGB();
            const alpha = @as(f64, @floatFromInt(src.alpha)) / 255;
            pixel.* = @backingInt(clampedRGBA(rgb * shade, src.alpha));
            const sum = &sums[(i / 64) * 4 + (i % 16) / 4];
            sum.* = @as(Color, sum.*) + (rgb * @as(Color, @splat(alpha)) * shade + @as(Color, @splat(255 * (1 - alpha))));
        }
        for (&sums, patch) |*sum, *pixel| {
            const average: @Vector(3, u8) = @round(@as(Color, sum.*) / @as(Color, @splat(16)));
            pixel.* = @backingInt(color.RGBA.fromChannels(average, 255));
        }
    }
};

pub const FaceCount = u16;

pub fn catalog(side: Side, cubes: []const Cube, atlas: []const u32, faces: []Face, tiles: []u32, samples: []u32) !FaceCount {
    if (cubes.len > std.math.maxInt(FaceCount)) return error.TooManyFaces;
    const basis = view(side);
    var count: FaceCount = 0;
    next: for (cubes, 0..) |*cube, i| {
        for (cube.tiles) |id| if (id >= atlas.len / 256) return error.InvalidTile;
        const face = cube.project(&basis, @intCast(i));
        for (faces[0..count]) |*other| {
            if (other.origin == face.origin and other.dx == face.dx and other.dy == face.dy) continue :next;
        }
        faces[count] = face;
        face.sample(atlas, basis.light, tiles[@as(usize, count) * 256 ..][0..256], samples[@as(usize, count) * 16 ..][0..16]);
        count += 1;
    }
    return count;
}

pub fn raster(indices: []const u32, columns: u16, tiles: []const u32, left: u32, top: u32, width: u32, output: []u32) !void {
    if (columns == 0 or width == 0 or output.len % width != 0) return error.BadSize;
    const rows = indices.len / columns;
    if (rows > std.math.maxInt(u16) or @as(u64, left) + width > @as(u32, columns) * 16 or
        @as(u64, top) + output.len / width > rows * 16) return error.BadSize;
    for (0..output.len / width) |row| {
        const y = top + row;
        var x = left;
        while (x < left + width) {
            const index = indices[(y / 16) * columns + x / 16];
            const length = @min(16 - x % 16, left + width - x);
            const dest = output[row * width + (x - left) ..][0..length];
            if (index == matching.air) {
                @memset(dest, 0);
            } else {
                if (index >= tiles.len / 256) return error.InvalidTile;
                const start = @as(usize, index) * 256 + (y % 16) * 16 + (x % 16);
                @memcpy(dest, tiles[start..][0..length]);
            }
            x += length;
        }
    }
}

test "axis turns and UV lock project onto the selected world face" {
    var cube: Cube = .{ .tiles = .{ 0, 1, 2, 3, 4, 5 }, .x = 1, .y = 0, .lock = 0 };
    const north = cube.project(&view(.north), 0);
    try std.testing.expectEqual(4 * 256 + 255, north.origin);
    try std.testing.expectEqual(-1, north.dx);
    try std.testing.expectEqual(-16, north.dy);
    try std.testing.expectEqual(256 + 255, cube.project(&view(.down), 0).origin);
    cube.x = 0;
    cube.y = 1;
    try std.testing.expectEqual(256, cube.project(&view(.east), 0).origin);
    try std.testing.expectEqual(4 * 256 + 240, cube.project(&view(.up), 0).origin);
    cube.lock = 1;
    try std.testing.expectEqual(4 * 256, cube.project(&view(.up), 0).origin);
}

test "rotated and mirrored UVs are baked into the face exactly once" {
    var layers: [1]Layer = .{.{ .from = .{ 0, 0, 0 }, .to = .{ 16, 16, 16 }, .uv = .{ 0, 0, 16, 16 }, .rotation = 1, .tint = 0xffffff, .pixels = undefined }};
    for (&layers[0].pixels, 0..) |*pixel, i| pixel.* = 0xff000000 | @as(u32, @intCast(i));
    var out: [256]u32 = undefined;
    var order: [1]u32 = undefined;
    compose(.up, &layers, &order, &out);
    try std.testing.expectEqual(0xff0000f0, out[0]);
    try std.testing.expectEqual(0xff000000, out[15]);
    layers[0].rotation = 0;
    layers[0].uv = .{ 0, 16, 16, 0 };
    compose(.north, &layers, &order, &out);
    try std.testing.expectEqual(0xff0000ff, out[15]);
    try std.testing.expectEqual(0xff000000, out[240]);
}
