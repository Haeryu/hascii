const std = @import("std");
const schematic = @import("schematic.zig");
const blocks = @import("blocks.zig");
const matching = @import("matching.zig");

const Layout = @This();
const Control = enum(u32) {
    repeat = 1,
    chain,
    lever,
    marker,
    track,
};
size: Position,
states: []schematic.State,
ids: []u32,
placed: u32,
commands: []const Command,

// Keep the clock inside the schematic to avoid shared scoreboard names.
pub const Position = [3]u16;
const strict_clone_version = 4325; // Java 1.21.5
const Command = struct {
    position: Position,
    text: []const u8,
};

const Board = struct {
    size: Position,
    horizontal: u2,
    vertical: u2,
    depth: u2,
    front: u16,
    margin: u2,

    fn point(self: *const Board, column: u16, height: u16, depth: u16) Position {
        var position: Position = undefined;
        position[self.horizontal] = column;
        position[self.vertical] = height + self.margin;
        position[self.depth] = depth;
        return position;
    }
    fn control(self: *const Board, index: u16, clock: bool) Position {
        var position: Position = @splat(0);
        position[self.horizontal] = index;
        position[2 - self.horizontal] = @intFromBool(clock);
        return position;
    }
    fn offset(self: *const Board, position: Position) usize {
        return (@as(usize, position[1]) * self.size[2] + position[2]) * self.size[0] + position[0];
    }
};

fn relative(writer: *std.Io.Writer, position: Position, origin: Position) !void {
    for (position, origin) |coordinate, start| {
        const delta = @as(i32, @intCast(coordinate)) - @as(i32, @intCast(start));
        try writer.print(" ~{d}", .{delta});
    }
}

fn clone(allocator: std.mem.Allocator, origin: Position, marker: ?Position, start: Position, end: Position, destination: Position, mode: []const u8) !Command {
    var buffer = std.Io.Writer.Allocating.init(allocator);
    try buffer.writer.writeAll("execute");
    if (marker) |position| {
        try buffer.writer.writeAll(" if block");
        try relative(&buffer.writer, position, origin);
        try buffer.writer.writeAll(" minecraft:gold_block");
    }
    // A scheduled command can still run once after power loss. Recheck power before cloning.
    try buffer.writer.writeAll(" if data block");
    try relative(&buffer.writer, .{ 0, 0, 0 }, origin);
    try buffer.writer.writeAll(" {powered:1b} run clone");
    try relative(&buffer.writer, start, origin);
    try relative(&buffer.writer, end, origin);
    try relative(&buffer.writer, destination, origin);
    try buffer.writer.writeAll(mode);
    return .{ .position = origin, .text = buffer.written() };
}

pub fn arrange(allocator: std.mem.Allocator, build: *const schematic.Build) !Layout {
    const animated = build.ticks.len > 0;
    const margin: u2 = if (animated) 2 else 0;
    const frame_count = @max(1, build.ticks.len);
    if (build.ticks.len == 1 or build.ticks.len > 65533 or build.rows > std.math.maxInt(u16) - @as(u16, margin)) return error.InvalidSize;
    const frame_pixels = @as(usize, build.columns) * build.rows;
    if (frame_pixels == 0 or @as(u64, frame_pixels) * frame_count != build.indices.len) return error.InvalidSize;
    const view = blocks.view(build.side);
    const horizontal: u2 = if (view.right[0] != 0) 0 else 2;
    const vertical: u2 = if (view.down[1] != 0) 1 else 2;
    const depth = 3 - horizontal - vertical;
    var period: u16 = 0;
    for (build.ticks) |duration| {
        if (duration == 0 or duration > 65534 - period) return error.InvalidSize;
        period += @intCast(duration);
    }
    // Java limits a single clone command to 32,768 blocks by default.
    const clone_limit = 32768;
    const tile_side = std.math.sqrt(clone_limit);
    const columns = (@as(usize, build.columns) + tile_side - 1) / tile_side;
    const rows = (@as(usize, build.rows) + tile_side - 1) / tile_side;
    const command_count = if (animated) @as(u64, columns) * rows * build.ticks.len + (@as(u32, period) + clone_limit - 1) / clone_limit + 1 else 0;
    if (command_count > 65535) return error.InvalidSize;
    var size: Position = undefined;
    size[horizontal] = @intCast(@max(build.columns, period + 1, command_count));
    size[vertical] = build.rows + margin;
    size[depth] = @intCast(frame_count + margin);
    const volume = @as(u64, size[0]) * size[1] * size[2];
    if (volume > std.math.maxInt(usize) / @sizeOf(u32) or volume > std.math.maxInt(i32)) return error.InvalidSize;
    const board: Board = .{ .size = size, .margin = margin, .horizontal = horizontal, .vertical = vertical, .depth = depth, .front = if (view.normal[depth] > 0) size[depth] - 1 else 0 };
    var states = try std.ArrayList(schematic.State).initCapacity(allocator, build.palette.len + 6);
    states.appendAssumeCapacity(.{ .name = "minecraft:air", .properties = "" });
    const remap = try allocator.alloc(u32, build.palette.len);
    @memset(remap, 0);
    const ids = try allocator.alloc(u32, @intCast(volume));
    @memset(ids, 0);
    const commands = try allocator.alloc(Command, @intCast(command_count));
    var layout: Layout = .{ .size = size, .states = undefined, .ids = ids, .placed = 0, .commands = commands };
    if (animated) {
        const facing = if (horizontal == 0) "conditional=false,facing=east" else "conditional=false,facing=south";
        const controller: [5]schematic.State = .{
            .{ .name = "minecraft:repeating_command_block", .properties = facing },
            .{ .name = "minecraft:chain_command_block", .properties = facing },
            .{ .name = "minecraft:lever", .properties = "face=floor,facing=north,powered=false" },
            .{ .name = "minecraft:gold_block", .properties = "" },
            .{ .name = "minecraft:stone", .properties = "" },
        };
        states.appendSliceAssumeCapacity(&controller);
        // A screen and its controller can share palette entries.
        for (build.palette, 0..) |*state, id| for (&controller, 1..) |*entry, index| {
            if (std.mem.eql(u8, entry.name, state.name) and std.mem.eql(u8, entry.properties, state.properties)) remap[id] = @intCast(index);
        };
        ids[board.offset(.{ 0, 1, 0 })] = @backingInt(Control.lever);
        for (0..period + 1) |index| ids[board.offset(board.control(@intCast(index), true))] = @backingInt(if (index == 0) Control.marker else Control.track);
    }

    // Shape updates can change the faces of adjacent mushroom blocks.
    const frame_mode = if (build.version >= strict_clone_version) " strict replace" else " replace";
    var next: u16 = 0;
    var tick: u16 = 0;
    for (0..frame_count) |index| {
        const layer: u16 = @intCast(if (board.front == 0) index + margin else frame_count - 1 - index);
        const frame = build.indices[index * frame_pixels ..][0..frame_pixels];
        for (frame, 0..) |id, i| {
            if (id == matching.air) continue;
            if (id >= remap.len) return error.InvalidBlock;
            if (remap[id] == 0) {
                remap[id] = @intCast(states.items.len);
                states.appendAssumeCapacity(build.palette[id]);
            }
            layout.placed += 1;
            const column: u16 = @intCast(i % build.columns);
            const row: u16 = @intCast(i / build.columns);
            const x = if (view.right[horizontal] > 0) column else build.columns - 1 - column;
            const y = if (view.down[vertical] > 0) row else build.rows - 1 - row;
            ids[board.offset(board.point(x, y, layer))] = remap[id];
            if (animated and index == 0) ids[board.offset(board.point(x, y, board.front))] = remap[id];
        }
        if (!animated) break;
        for (0..rows) |row| for (0..columns) |column| {
            const x: u16 = @intCast(column * tile_side);
            const y: u16 = @intCast(row * tile_side);
            const end = board.point(@min(x +| tile_side, build.columns) - 1, @min(y +| tile_side, build.rows) - 1, layer);
            commands[next] = try clone(allocator, board.control(next, false), board.control(tick, true), board.point(x, y, layer), end, board.point(x, y, board.front), frame_mode);
            next += 1;
        };
        tick += @intCast(build.ticks[index]);
    }
    layout.states = states.items;
    if (!animated) return layout;
    // Shift backwards so each tick moves the marker only once.
    var stop = period;
    while (stop > 0) {
        const start = stop -| clone_limit;
        commands[next] = try clone(allocator, board.control(next, false), null, board.control(start, true), board.control(stop - 1, true), board.control(start + 1, true), " replace force");
        next += 1;
        stop = start;
    }
    const last = board.control(period, true);
    commands[next] = try clone(allocator, board.control(next, false), null, last, last, board.control(0, true), " replace force");
    for (commands, 0..) |*command, index| ids[board.offset(command.position)] = @backingInt(if (index == 0) Control.repeat else Control.chain);
    return layout;
}

test "player keeps all six orientations and a private clock beside each screen" {
    const palette: [2]schematic.State = .{
        .{ .name = "minecraft:white_concrete", .properties = "" },
        .{ .name = "minecraft:stone", .properties = "" },
    };
    for (0..6) |side| {
        var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
        defer arena.deinit();
        const build: schematic.Build = .{
            .columns = 3,
            .rows = 2,
            .indices = &.{ 0, 1, matching.air, 1, 0, 1, 1, matching.air, 0, 0, 1, 0 },
            .side = @fromBackingInt(@intCast(side)),
            .palette = &palette,
            .version = 1,
            .timestamp = 0,
            .ticks = &.{ 1, 3 },
        };
        const layout = try arrange(arena.allocator(), &build);
        try std.testing.expectEqual(4, layout.commands.len);
        const horizontal: u2 = if (side == 2 or side == 3) 2 else 0;
        try std.testing.expectEqual(5, layout.size[horizontal]);
        for (layout.commands, 0..) |*command, index| {
            try std.testing.expectEqual(index, command.position[horizontal]);
            try std.testing.expect(std.mem.startsWith(u8, command.text, if (index < 2) "execute if block" else "execute if data block"));
            try std.testing.expect(std.mem.indexOf(u8, command.text, " {powered:1b} run clone ") != null);
            try std.testing.expect(std.mem.indexOf(u8, command.text, " strict ") == null);
        }
        const lever = layout.ids[@as(usize, layout.size[0]) * layout.size[2]];
        try std.testing.expectEqualStrings("minecraft:lever", layout.states[lever].name);
        try std.testing.expectEqual(1, std.mem.countScalar(u32, layout.ids, lever));
        var invalid = build;
        invalid.ticks = &.{ 1, 0 };
        try std.testing.expectError(error.InvalidSize, arrange(arena.allocator(), &invalid));
    }
}

test "large animation planes are tiled below the clone volume" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const area = 182 * 182;
    const indices = try arena.allocator().alloc(u32, area * 2);
    @memset(indices, matching.air);
    const build: schematic.Build = .{ .columns = 182, .rows = 182, .side = .north, .indices = indices, .palette = &.{}, .version = 1, .timestamp = 0, .ticks = &.{ 2, 2 } };
    const layout = try arrange(arena.allocator(), &build);
    try std.testing.expectEqual(10, layout.commands.len);
    try std.testing.expect(std.mem.indexOf(u8, layout.commands[0].text, "~180 ~182") != null);
}
