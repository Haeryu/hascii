const std = @import("std");
const sort = @import("../sort.zig");
const blocks = @import("blocks.zig");
const Layout = @import("Layout.zig");
const matching = @import("matching.zig");

pub const State = struct {
    name: []const u8,
    properties: []const u8,
};

pub const Build = struct {
    columns: u16,
    rows: u16,
    side: blocks.Side,
    indices: []const u32,
    palette: []const State,
    version: u32,
    timestamp: u64,

    ticks: []const u32,

    pub fn encode(self: *const Build, allocator: std.mem.Allocator, format: Format) ![]u8 {
        if (self.columns == 0 or self.rows == 0 or self.indices.len > std.math.maxInt(i32)) return error.InvalidSize;
        if (self.ticks.len == 0) {
            if (format == .player or @as(usize, self.columns) * self.rows != self.indices.len) return error.InvalidSize;
        } else if (format != .player and format != .nbt) return error.InvalidSize;
        var data: std.Io.Writer.Allocating = .init(allocator);
        errdefer data.deinit();
        if (format == .csv) {
            try materials(allocator, &data.writer, self);
        } else {
            var arena: std.heap.ArenaAllocator = .init(allocator);
            defer arena.deinit();
            const layout: Layout = try .arrange(arena.allocator(), self, format);
            const nbt: Nbt = .{ .out = &data.writer };
            try nbt.tag(.compound, "");
            switch (format) {
                .schem, .player => try nbt.sponge(&layout, self.version),
                .nbt => try nbt.structure(&layout, self.version),
                .litematic => try nbt.litematica(&layout, self.version, self.timestamp),
                .csv => unreachable,
            }
            try nbt.end();
        }
        return data.toOwnedSlice();
    }
};

pub const Format = enum(u32) { schem, litematic, csv, player, nbt };

const Material = struct {
    name: []const u8,
    count: u64,
    fn less(a: *const Material, b: *const Material) bool {
        if (a.count != b.count) return a.count > b.count;
        return std.mem.lessThan(u8, a.name, b.name);
    }
};

fn materials(allocator: std.mem.Allocator, out: *std.Io.Writer, build: *const Build) !void {
    const counts = try allocator.alloc(u32, build.palette.len);
    defer allocator.free(counts);

    @memset(counts, 0);
    for (build.indices) |id| {
        if (id == matching.air) continue;
        if (id >= counts.len) return error.InvalidBlock;
        counts[id] += 1;
    }
    var items: std.ArrayList(Material) = .empty;
    defer items.deinit(allocator);
    for (build.palette, counts) |*state, count| {
        if (count == 0) continue;
        const units: u64 = if (std.mem.eql(u8, state.properties, "type=double")) 2 else if (std.mem.eql(u8, state.properties, "layers=8")) 8 else 1;
        for (items.items) |*item| {
            if (!std.mem.eql(u8, state.name, item.name)) continue;
            item.count += units * count;
            break;
        } else try items.append(allocator, .{ .name = state.name, .count = units * count });
    }
    sort.heap(Material, items.items, Material.less);
    try out.writeAll("Block,Count\r\n");
    for (items.items) |*item| try out.print("{s},{d}\r\n", .{ item.name, item.count });
}

const Nbt = struct {
    out: *std.Io.Writer,

    const Tag = enum(u8) {
        byte = 1,
        short = 2,
        int = 3,
        long = 4,
        bytes = 7,
        string = 8,
        list = 9,
        compound = 10,
        ints = 11,
        longs = 12,
    };

    fn text(self: Nbt, value: []const u8) !void {
        if (value.len > 65535) return error.InvalidName;
        try self.out.writeInt(u16, @intCast(value.len), .big);
        try self.out.writeAll(value);
    }

    fn tag(self: Nbt, kind: Tag, name: []const u8) !void {
        try self.out.writeByte(@backingInt(kind));
        try self.text(name);
    }

    fn end(self: Nbt) !void {
        try self.out.writeByte(0);
    }

    fn number(self: Nbt, name: []const u8, value: u32) !void {
        try self.tag(.int, name);
        try self.out.writeInt(u32, value, .big);
    }

    fn string(self: Nbt, name: []const u8, value: []const u8) !void {
        try self.tag(.string, name);
        try self.text(value);
    }

    fn positionCompound(self: Nbt, name: []const u8, xyz: Layout.Position) !void {
        try self.tag(.compound, name);
        for ([3][]const u8{ "x", "y", "z" }, xyz) |axis, coordinate| try self.number(axis, @intCast(coordinate));
        try self.end();
    }

    fn list(self: Nbt, name: []const u8, element: Tag, count: u32) !void {
        try self.tag(.list, name);
        try self.out.writeByte(@backingInt(element));
        try self.out.writeInt(u32, count, .big);
    }

    fn palette(self: Nbt, name: []const u8, states: []const State, modern: bool) !void {
        try self.list(name, .compound, @intCast(states.len));
        for (states) |*state| {
            try self.string(if (modern) "id" else "Name", state.name);
            if (state.properties.len != 0) {
                try self.tag(.compound, if (modern) "properties" else "Properties");
                var properties = std.mem.splitScalar(u8, state.properties, ',');
                while (properties.next()) |pair| {
                    const pos = std.mem.indexOfScalar(u8, pair, '=') orelse return error.InvalidState;
                    try self.string(pair[0..pos], pair[pos + 1 ..]);
                }
                try self.end();
            }
            try self.end();
        }
    }

    fn commandData(self: Nbt, command_text: []const u8, automatic: bool) !void {
        try self.string("Command", command_text);
        try self.tag(.byte, "auto");
        try self.out.writeByte(@intFromBool(automatic));
        try self.tag(.byte, "TrackOutput");
        try self.out.writeByte(0);
    }

    fn positionList(self: Nbt, name: []const u8, xyz: Layout.Position) !void {
        try self.list(name, .int, 3);
        for (xyz) |coordinate| try self.out.writeInt(u32, coordinate, .big);
    }

    fn structure(self: Nbt, layout: *const Layout, version: u32) !void {
        try self.number("DataVersion", version);
        try self.positionList("size", layout.size);
        const block_state_id_version = 5009; // Java 26.3 snapshot 7
        try self.palette("palette", layout.states, version >= block_state_id_version);

        // Keep air inside cloned rectangles so a transparent pixel erases the previous frame.
        try self.list("blocks", .compound, layout.placed);
        var command_index: usize = 0;
        for (layout.ids, 0..) |id, index| {
            if (id == 0 and layout.positions.len == 0) continue;
            const position = layout.positionAt(index);
            try self.positionList("pos", position);
            try self.number("state", id);
            if (command_index < layout.commands.len and std.mem.eql(u16, &position, &layout.commands[command_index].position)) {
                try self.tag(.compound, "nbt");
                try self.string("id", "minecraft:command_block");
                try self.commandData(layout.commands[command_index].text, command_index != 0);
                try self.end();
                command_index += 1;
            }
            try self.end();
        }
        if (command_index != layout.commands.len) return error.InvalidState;
        try self.list("entities", .compound, 0);
    }

    fn sponge(self: Nbt, layout: *const Layout, version: u32) !void {
        try self.tag(.compound, "Schematic");
        try self.number("Version", 3);
        try self.number("DataVersion", version);
        for ([3][]const u8{ "Width", "Height", "Length" }, layout.size) |name, extent| {
            try self.tag(.short, name);
            try self.out.writeInt(u16, @intCast(extent), .big);
        }
        try self.tag(.ints, "Offset");
        try self.out.writeInt(u32, 3, .big);
        try self.out.splatByteAll(0, 12);
        try self.tag(.compound, "Blocks");
        try self.tag(.compound, "Palette");
        for (layout.states, 0..) |*state, i| {
            if (state.properties.len == 0) {
                try self.number(state.name, @intCast(i));
            } else {
                const length = state.name.len + state.properties.len + 2;
                if (length > 65535) return error.InvalidName;
                try self.out.writeByte(@backingInt(Tag.int));
                try self.out.writeInt(u16, @intCast(length), .big);
                try self.out.print("{s}[{s}]", .{ state.name, state.properties });
                try self.out.writeInt(u32, @intCast(i), .big);
            }
        }
        try self.end();
        try self.tag(.bytes, "Data");
        var length: u64 = 0;
        for (layout.ids) |id| length += (@max(1, 32 - @clz(id)) + 6) / 7;
        if (length > std.math.maxInt(i32)) return error.InvalidSize;
        try self.out.writeInt(u32, @intCast(length), .big);
        for (layout.ids) |id| try self.out.writeUleb128(id);
        try self.list("BlockEntities", .compound, @intCast(layout.commands.len));
        for (layout.commands, 0..) |*command, index| {
            try self.tag(.ints, "Pos");
            try self.out.writeInt(u32, 3, .big);
            for (command.position) |coordinate| try self.out.writeInt(u32, @intCast(coordinate), .big);
            try self.string("Id", "minecraft:command_block");
            try self.tag(.compound, "Data");
            try self.commandData(command.text, index != 0);
            try self.end();
            try self.end();
        }
        try self.end();
        try self.end();
    }

    fn litematica(self: Nbt, layout: *const Layout, version: u32, now: u64) !void {
        try self.number("Version", 6);
        try self.number("SubVersion", 1);
        try self.number("MinecraftDataVersion", version);
        try self.tag(.compound, "Metadata");
        try self.string("Name", "hascii");
        try self.string("Author", "hascii");
        try self.string("Description", "");
        try self.number("RegionCount", 1);
        try self.number("TotalVolume", @intCast(layout.ids.len));
        try self.number("TotalBlocks", layout.placed);
        for ([2][]const u8{ "TimeCreated", "TimeModified" }) |name| {
            try self.tag(.long, name);
            try self.out.writeInt(u64, now, .big);
        }
        try self.positionCompound("EnclosingSize", layout.size);
        try self.end();
        try self.tag(.compound, "Regions");
        try self.tag(.compound, "art");
        try self.positionCompound("Position", .{ 0, 0, 0 });
        try self.positionCompound("Size", layout.size);
        try self.palette("BlockStatePalette", layout.states, false);
        try self.tag(.longs, "BlockStates");
        // Litematica permits a palette index to span two words.
        const bits: u8 = @intCast(@max(2, @bitSizeOf(usize) - @clz(layout.states.len - 1)));
        const words = (@as(u64, bits) * layout.ids.len + 63) / 64;
        try self.out.writeInt(u32, @intCast(words), .big);
        var used: u8 = 0;
        var word: u64 = 0;
        for (layout.ids) |id| {
            word |= @as(u64, id) << @intCast(used);
            used += bits;
            if (used >= 64) {
                try self.out.writeInt(u64, word, .big);
                used -= 64;
                word = id >> @intCast(bits - used);
            }
        }
        if (used > 0) try self.out.writeInt(u64, word, .big);
        for ([4][]const u8{ "Entities", "TileEntities", "PendingBlockTicks", "PendingFluidTicks" }) |name| try self.list(name, .compound, 0);
        try self.end();
        try self.end();
    }
};

test "raster goes to XZY without holes or reflections for all six faces" {
    const palette: [6]State = @splat(.{ .name = "test", .properties = "" });
    const expected: [6][6]u32 = .{ .{ 4, 5, 6, 1, 2, 3 }, .{ 6, 5, 4, 3, 2, 1 }, .{ 6, 5, 4, 3, 2, 1 }, .{ 4, 5, 6, 1, 2, 3 }, .{ 1, 2, 3, 4, 5, 6 }, .{ 4, 5, 6, 1, 2, 3 } };
    const sizes: [6]Layout.Position = .{ .{ 3, 2, 1 }, .{ 3, 2, 1 }, .{ 1, 2, 3 }, .{ 1, 2, 3 }, .{ 3, 1, 2 }, .{ 3, 1, 2 } };
    for (expected, sizes, 0..) |ids, size, i| {
        const scene: Build = .{ .columns = 3, .rows = 2, .side = @fromBackingInt(@intCast(i)), .indices = &.{ 0, 1, 2, 3, 4, 5 }, .palette = &palette, .version = 1, .timestamp = 0, .ticks = &.{} };
        var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
        defer arena.deinit();
        const layout = try Layout.arrange(arena.allocator(), &scene, .schem);
        try std.testing.expectEqual(size, layout.size);
        try std.testing.expectEqualSlices(u32, &ids, layout.ids);
    }
}

test "air occupies a position but contributes no material" {
    const palette: [2]State = .{ .{ .name = "minecraft:white_wool", .properties = "" }, .{ .name = "minecraft:oak_slab", .properties = "type=double" } };
    const scene: Build = .{ .columns = 3, .rows = 2, .side = .south, .indices = &.{ matching.air, 0, 0, 0, matching.air, 1 }, .palette = &palette, .version = 1, .timestamp = 123, .ticks = &.{} };
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const layout = try Layout.arrange(arena.allocator(), &scene, .schem);
    try std.testing.expectEqualSlices(u32, &.{ 1, 0, 2, 0, 1, 1 }, layout.ids);
    const csv = try scene.encode(std.testing.allocator, .csv);
    defer std.testing.allocator.free(csv);
    try std.testing.expectEqualStrings("Block,Count\r\nminecraft:white_wool,3\r\nminecraft:oak_slab,2\r\n", csv);
    var empty = scene;
    empty.indices = &.{ matching.air, matching.air, matching.air, matching.air, matching.air, matching.air };
    const blank = try empty.encode(std.testing.allocator, .csv);
    defer std.testing.allocator.free(blank);
    try std.testing.expectEqualStrings("Block,Count\r\n", blank);
}
