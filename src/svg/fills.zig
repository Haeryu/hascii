const std = @import("std");
const Geometry = @import("../Geometry.zig");
const bezier = @import("../bezier.zig");
const art_image = @import("../art_image.zig");
const color = @import("../color.zig");

const no_index = std.math.maxInt(u32);

const Region = struct {
    size: u32,
    first: u32,
    last: u32,

    const empty: Region = .{ .size = 0, .first = no_index, .last = no_index };

    fn append(self: *Region, next: []u32, index: u32) void {
        if (self.first == no_index) self.first = index else next[self.last] = index;
        self.last = index;
        self.size += 1;
    }
};

// Equal-size regions retain the order of their first pixel or edge.
const BySize = struct {
    regions: []const Region,
    descending: bool,

    fn less(self: *const BySize, a: u32, b: u32) bool {
        const left = &self.regions[a];
        const right = &self.regions[b];
        if (left.size == right.size) return left.first < right.first;
        return if (self.descending) left.size > right.size else left.size < right.size;
    }
};

const RegionMap = struct {
    source: *const art_image.Image,
    labels: []u32,
    colors: []const u32,

    // Merge antialias fragments to suppress rounded islands along a boundary.
    fn absorb(self: *const RegionMap, regions: []Region, next: []u32, ids: *std.ArrayList(u32)) void {
        const min_region_pixels = 20;
        @memset(next, no_index);
        for (self.labels, 0..) |id, i| {
            if (id == no_index) continue;
            if (regions[id].size == 0) ids.appendAssumeCapacity(id);
            regions[id].append(next, @intCast(i));
        }
        const smallest_first: BySize = .{ .regions = regions, .descending = false };
        std.sort.heap(u32, ids.items, &smallest_first, BySize.less);
        for (ids.items) |initial| {
            const id = self.labels[regions[initial].first];
            const region = &regions[id];
            if (region.size >= min_region_pixels) continue;
            var best: i32 = std.math.maxInt(i32);
            var target = id;
            var i = regions[initial].first;
            while (i != no_index) : (i = next[i]) {
                const neighbours: [4]u32 = .{
                    if (i % self.source.width > 0) i - 1 else i,
                    if (i % self.source.width + 1 < self.source.width) i + 1 else i,
                    if (i >= self.source.width) i - self.source.width else i,
                    if (i < self.labels.len - self.source.width) i + self.source.width else i,
                };
                for (neighbours) |j| {
                    const other = self.labels[j];
                    if (other == id or other == no_index) continue;
                    const delta = colorDifference(self.colors[id], self.colors[other]);
                    const distance = @reduce(.Add, delta * delta);
                    if (distance < best) {
                        best = distance;
                        target = other;
                    }
                }
            }
            if (target == id) continue;
            i = regions[initial].first;
            while (i != no_index) : (i = next[i]) self.labels[i] = target;
            const dest = &regions[target];
            dest.size += region.size;
            if (dest.size < min_region_pixels) {
                next[dest.last] = regions[initial].first;
                dest.last = regions[initial].last;
            }
            region.size = 0;
        }
    }

    fn colorDifference(first: u32, second: u32) @Vector(3, i32) {
        const a: @Vector(3, i32) = color.RGBA.fromHex(first).toChannels();
        const b: @Vector(3, i32) = color.RGBA.fromHex(second).toChannels();
        return a - b;
    }

    fn projection(pixel: color.RGBA, origin: color.RGBA, delta: *const [3]i32, norm: i32) f32 {
        const sample: @Vector(3, i32) = pixel.toChannels();
        const start: @Vector(3, i32) = origin.toChannels();
        const position = @reduce(.Add, delta.* * (sample - start));
        return @as(f32, @floatFromInt(std.math.clamp(position, 0, norm))) / @as(f32, @floatFromInt(norm));
    }

    fn offset(self: *const RegionMap, i: u32, j: u32) f32 {
        if (self.labels[i] == no_index or self.labels[j] == no_index) return 0;
        const origin = color.RGBA.fromHex(self.colors[self.labels[i]]);
        const delta: [3]i32 = colorDifference(self.colors[self.labels[j]], self.colors[self.labels[i]]);
        const norm = @reduce(.Add, @as(@Vector(3, i32), delta) * delta);
        if (norm == 0) return 0;
        const shift = 1 - projection(self.source.data[i], origin, &delta, norm) - projection(self.source.data[j], origin, &delta, norm);
        return if (shift < -0.5) -0.5 else if (shift > 0.5) 0.5 else shift;
    }

    fn vertex(self: *const RegionMap, vertex_index: u32) Geometry.Point {
        const stride = @as(u32, self.source.width) + 1;
        const x = vertex_index % stride;
        const y = vertex_index / stride;
        const i = y * self.source.width + x;
        var vertex_x: f32 = @floatFromInt(x);
        var vertex_y: f32 = @floatFromInt(y);
        if (x > 0 and x < self.source.width) {
            const top = y > 0 and self.labels[i - self.source.width - 1] != self.labels[i - self.source.width];
            const bottom = y < self.source.height and self.labels[i - 1] != self.labels[i];
            if (top) vertex_x += self.offset(i - self.source.width - 1, i - self.source.width) / (if (bottom) @as(f32, 2) else 1);
            if (bottom) vertex_x += self.offset(i - 1, i) / (if (top) @as(f32, 2) else 1);
        }
        if (y > 0 and y < self.source.height) {
            const left = x > 0 and self.labels[i - self.source.width - 1] != self.labels[i - 1];
            const right = x < self.source.width and self.labels[i - self.source.width] != self.labels[i];
            if (left) vertex_y += self.offset(i - self.source.width - 1, i - 1) / (if (right) @as(f32, 2) else 1);
            if (right) vertex_y += self.offset(i - self.source.width, i) / (if (left) @as(f32, 2) else 1);
        }
        return .{ vertex_x, vertex_y };
    }
};

const Edge = struct { from: u32, to: u32, next: u32 };

pub const Boundaries = struct {
    edges: std.ArrayList(Edge),
    ids: std.ArrayList(u32),

    pub const empty: Boundaries = .{ .edges = .empty, .ids = .empty };

    // The edge list can overwrite the merge grid once all regions have been labelled.
    pub fn mergeGrid(self: *Boundaries, allocator: std.mem.Allocator, count: usize) ![]color.Channels {
        const size = try std.math.mul(usize, count, @sizeOf(color.Channels));
        self.edges.clearRetainingCapacity();
        try self.edges.ensureTotalCapacityPrecise(allocator, try std.math.divCeil(usize, size, @sizeOf(Edge)));
        return std.mem.bytesAsSlice(color.Channels, std.mem.sliceAsBytes(self.edges.allocatedSlice())[0..size]);
    }

    fn add(self: *Boundaries, allocator: std.mem.Allocator, id: u32, region: *Region, from: u32, to: u32) !void {
        const pos: u32 = @intCast(self.edges.items.len);
        try self.edges.append(allocator, .{ .from = from, .to = to, .next = no_index });
        if (region.first == no_index) {
            region.first = pos;
            self.ids.appendAssumeCapacity(id);
        } else self.edges.items[region.last].next = pos;
        region.last = pos;
    }
};

pub fn write(allocator: std.mem.Allocator, out: *Geometry, source: *const art_image.Image, labels: []u32, colors: []const u32, tolerance: f32) !usize {
    const regions_by_pixel: RegionMap = .{ .source = source, .labels = labels, .colors = colors };
    const workspace = out.workspace(allocator, .svg);
    workspace.boundary.edges.clearRetainingCapacity();
    workspace.boundary.ids.clearRetainingCapacity();
    try workspace.boundary.ids.ensureTotalCapacityPrecise(allocator, colors.len);

    const regions = try workspace.regions.get(allocator, Region, colors.len);
    @memset(regions, .empty);
    regions_by_pixel.absorb(regions, try workspace.segments.boundary.get(allocator, u32, labels.len), &workspace.boundary.ids);
    workspace.boundary.ids.clearRetainingCapacity();
    for (regions) |*region| region.first = no_index;
    const stride = @as(u32, source.width) + 1;
    for (labels, 0..) |id, i| {
        if (id == no_index) continue;
        const vertex_index: u32 = @intCast(i + i / source.width);
        const region = &regions[id];
        if (i < source.width or labels[i - source.width] != id) try workspace.boundary.add(allocator, id, region, vertex_index, vertex_index + 1);
        if (i % source.width == source.width - 1 or labels[i + 1] != id) try workspace.boundary.add(allocator, id, region, vertex_index + 1, vertex_index + 1 + stride);
        if (i + source.width >= source.data.len or labels[i + source.width] != id) try workspace.boundary.add(allocator, id, region, vertex_index + 1 + stride, vertex_index + stride);
        if (i % source.width == 0 or labels[i - 1] != id) try workspace.boundary.add(allocator, id, region, vertex_index + stride, vertex_index);
    }
    const largest_first: BySize = .{ .regions = regions, .descending = true };
    std.sort.heap(u32, workspace.boundary.ids.items, &largest_first, BySize.less);
    // At a saddle, consuming the later edge first keeps holes on the same path.
    const outgoing = try workspace.segments.boundary.get(allocator, [2]u32, try std.math.mul(usize, stride, @as(usize, source.height) + 1));
    @memset(outgoing, .{ no_index, no_index });
    for (workspace.boundary.ids.items) |id| {
        try out.addWords(allocator, &.{@intCast(colors[id])});
        const start_path = try out.beginWords(allocator);
        const first = regions[id].first;
        var index = first;
        while (index != no_index) : (index = workspace.boundary.edges.items[index].next) {
            const edge = &workspace.boundary.edges.items[index];
            const previous = outgoing[edge.from][0];
            outgoing[edge.from] = .{ edge.to, previous };
        }
        index = first;
        while (index != no_index) : (index = workspace.boundary.edges.items[index].next) {
            const start = workspace.boundary.edges.items[index].from;
            if (outgoing[start][0] == no_index) continue;
            out.scanner.path.clearRetainingCapacity();
            var vertex_index = start;
            while (true) {
                try out.scanner.path.append(allocator, regions_by_pixel.vertex(vertex_index));
                const next = outgoing[vertex_index][0];
                const remaining = outgoing[vertex_index][1];
                outgoing[vertex_index] = .{ remaining, no_index };
                if (next == no_index) return error.OpenContour;
                if (next == start) break;
                vertex_index = next;
            }
            if (out.scanner.path.items.len < 4) continue;
            for (0..3) |_| bezier.smooth(out.scanner.path.items, 0.24);
            try bezier.write(allocator, out, out.scanner.path.items, tolerance);
        }
        out.endWords(start_path);
    }
    return workspace.boundary.ids.items.len;
}

test "two contours touching at a corner retain both outgoing edges" {
    const pixels: [64]u32 = @splat(0xff000000);
    const colors: [64]u32 = @splat(0);
    var labels: [64]u32 = @splat(0);
    labels[3 * 8 + 3] = no_index;
    labels[4 * 8 + 4] = no_index;
    var out: Geometry = .empty;
    defer out.deinit(std.testing.allocator);
    const source: art_image.Image = try .init(&pixels, 8);
    const count = try write(std.testing.allocator, &out, &source, &labels, &colors, 0.4);
    try std.testing.expectEqual(1, count);
    try std.testing.expectEqual(out.words.items.len - 2, @as(usize, @intCast(out.words.items[1])));
    var i: usize = 2;
    var loops: usize = 0;
    while (i < out.words.items.len) : (loops += 1) {
        i += 2;
        while (out.words.items[i] != 0) i += 1 + 2 * @as(usize, @intCast(out.words.items[i]));
        i += 1;
    }
    try std.testing.expect(loops >= 2);
}

test "equal region sizes keep insertion order in either direction" {
    const regions: [3]Region = .{ .{ .size = 4, .first = 14, .last = no_index }, .{ .size = 2, .first = 12, .last = no_index }, .{ .size = 4, .first = 1, .last = no_index } };
    var ids: [3]u32 = .{ 2, 1, 0 };
    const smallest_first: BySize = .{ .regions = &regions, .descending = false };
    std.sort.heap(u32, &ids, &smallest_first, BySize.less);
    try std.testing.expectEqualSlices(u32, &.{ 1, 2, 0 }, &ids);
    const largest_first: BySize = .{ .regions = &regions, .descending = true };
    std.sort.heap(u32, &ids, &largest_first, BySize.less);
    try std.testing.expectEqualSlices(u32, &.{ 2, 0, 1 }, &ids);
}
