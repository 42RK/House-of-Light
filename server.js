/**
 * HOUSE OF LIGHT — COLLABORATIVE MULTIPLAYER 3D WORLD SERVER
 * ---------------------------------------------------------------------------
 * Authoritative room state + real-time WebSocket relay + static client hosting.
 * Preserves full world state across peers:
 *  - Live 3D light emitters & orientations (with local avatar names & hues)
 *  - Continuous & discontinuous luminous trajectories per player (and shared archive)
 *  - Shared quantized 1 u³ voxel lattice
 *  - Shared geometric topology (marked points, edges/chords, faces, solids)
 *  - Shared Home anchor coordinates & time
 *  - Automatic offline/solo graceful fallback on the client when disconnected
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// =========================================================================
// 1. AUTHORITATIVE ROOM STATE STORE
// =========================================================================
const rooms = new Map();

const PLAYER_PALETTE = [
    { name: 'Cyan', h: 0.54, sat: 0.92, light: 0.62, hex: '#38bdf8' },
    { name: 'Rose', h: 0.95, sat: 0.90, light: 0.64, hex: '#fb7185' },
    { name: 'Emerald', h: 0.42, sat: 0.88, light: 0.56, hex: '#34d399' },
    { name: 'Violet', h: 0.76, sat: 0.90, light: 0.66, hex: '#a78bfa' },
    { name: 'Amber', h: 0.11, sat: 0.94, light: 0.60, hex: '#fbbf24' },
    { name: 'Coral', h: 0.04, sat: 0.92, light: 0.62, hex: '#fb923c' },
    { name: 'Aqua', h: 0.48, sat: 0.90, light: 0.58, hex: '#2dd4bf' },
    { name: 'Magenta', h: 0.86, sat: 0.90, light: 0.64, hex: '#e879f9' }
];

function createRoom(roomId) {
    return {
        id: roomId,
        home: { x: 0, y: 0, z: 0, t: 0 },
        players: new Map(), // playerId -> { id, name, palette, pos, quat, hsl, voxelMode, leaveTrail, updatedAt }
        playerTrails: new Map(), // playerId -> Array<TrailPoint>
        archivedTrails: [], // Array<{ id, ownerId, ownerName, points }>
        voxels: new Map(), // "x,y,z" -> { x, y, z, h, sat, light, ownerId }
        topology: {
            markedPoints: [
                { id: 'P0', name: 'HOME', x: 0, y: 0, z: 0, s: 0, t: 0, isHome: true }
            ],
            connections: [],
            faces: [],
            solids: [],
            nextPt: 1
        },
        chatMessages: [], // Array<{ id, playerId, name, hex, text, ts }>
        nextColorIdx: 0
    };
}

function getOrCreateRoom(roomId) {
    const cleanId = String(roomId || 'lobby').trim().slice(0, 32) || 'lobby';
    if (!rooms.has(cleanId)) {
        rooms.set(cleanId, createRoom(cleanId));
    }
    return rooms.get(cleanId);
}

function serializeRoomSnapshot(room) {
    const playersObj = {};
    room.players.forEach((p, id) => {
        playersObj[id] = p;
    });

    const trailsObj = {};
    room.playerTrails.forEach((pts, id) => {
        trailsObj[id] = pts;
    });

    return {
        roomId: room.id,
        home: room.home,
        players: playersObj,
        playerTrails: trailsObj,
        archivedTrails: room.archivedTrails,
        voxels: Array.from(room.voxels.values()),
        topology: room.topology,
        chatMessages: room.chatMessages
    };
}

function broadcastToRoom(room, payloadObj, excludeWs = null) {
    const raw = JSON.stringify(payloadObj);
    for (const client of wss.clients) {
        if (client.readyState === 1 && client.roomId === room.id && client !== excludeWs) {
            client.send(raw);
        }
    }
}

// =========================================================================
// 2. STATIC HTTP FILE SERVER
// =========================================================================
const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
    try {
        const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        let reqPath = decodeURIComponent(parsedUrl.pathname);
        if (reqPath === '/') reqPath = '/index.html';

        const filePath = path.normalize(path.join(PUBLIC_DIR, reqPath));
        if (!filePath.startsWith(PUBLIC_DIR)) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('Forbidden');
            return;
        }

        fs.readFile(filePath, (err, data) => {
            if (err) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('Not Found');
                return;
            }
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
            res.end(data);
        });
    } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
    }
});

// =========================================================================
// 3. WEBSOCKET MULTIPLAYER PROTOCOL HANDLER
// =========================================================================
const wss = new WebSocketServer({ server });
let nextClientSeq = 1;

wss.on('connection', (ws) => {
    const playerId = `U${nextClientSeq++}_${Math.random().toString(36).slice(2, 6)}`;
    ws.playerId = playerId;
    ws.roomId = null;

    ws.on('message', (rawMsg) => {
        let msg;
        try {
            msg = JSON.parse(rawMsg.toString());
        } catch (err) {
            return;
        }
        if (!msg || typeof msg.type !== 'string') return;

        // 1. JOIN / SWITCH ROOM
        if (msg.type === 'join') {
            if (ws.roomId) {
                const prevRoom = rooms.get(ws.roomId);
                if (prevRoom) {
                    prevRoom.players.delete(playerId);
                    broadcastToRoom(prevRoom, { type: 'player_left', playerId }, ws);
                }
            }

            const room = getOrCreateRoom(msg.roomId);
            ws.roomId = room.id;

            const palette = PLAYER_PALETTE[room.nextColorIdx % PLAYER_PALETTE.length];
            room.nextColorIdx++;

            const cleanName = String(msg.name || '').trim().slice(0, 20) || `${palette.name} Explorer`;
            const playerState = {
                id: playerId,
                name: cleanName,
                palette,
                pos: { x: room.home.x, y: room.home.y, z: room.home.z },
                quat: [0, 0, 0, 1],
                hsl: { h: palette.h, sat: palette.sat, light: palette.light },
                voxelMode: false,
                leaveTrail: true,
                updatedAt: Date.now()
            };

            room.players.set(playerId, playerState);
            if (!room.playerTrails.has(playerId)) {
                room.playerTrails.set(playerId, [{
                    index: 0,
                    x: room.home.x,
                    y: room.home.y,
                    z: room.home.z,
                    s: 0,
                    t: room.home.t,
                    curvature: 0,
                    h: palette.h,
                    sat: palette.sat,
                    light: palette.light,
                    discontinuous: false
                }]);
            }

            ws.send(JSON.stringify({
                type: 'welcome',
                playerId,
                player: playerState,
                snapshot: serializeRoomSnapshot(room)
            }));

            broadcastToRoom(room, {
                type: 'player_joined',
                player: playerState
            }, ws);
            return;
        }

        const room = ws.roomId ? rooms.get(ws.roomId) : null;
        if (!room) return;
        const player = room.players.get(playerId);

        // 2. LIVE EMITTER POSE & COLOR TELEMETRY
        if (msg.type === 'pose' && player) {
            if (msg.pos) player.pos = msg.pos;
            if (msg.quat) player.quat = msg.quat;
            if (msg.hsl) player.hsl = msg.hsl;
            if (typeof msg.voxelMode === 'boolean') player.voxelMode = msg.voxelMode;
            if (typeof msg.leaveTrail === 'boolean') player.leaveTrail = msg.leaveTrail;
            player.updatedAt = Date.now();

            broadcastToRoom(room, {
                type: 'pose',
                playerId,
                pos: player.pos,
                quat: player.quat,
                hsl: player.hsl,
                voxelMode: player.voxelMode
            }, ws);
            return;
        }

        // 3. APPEND TRAIL VERTICES (BATCHED FOR LOW LATENCY)
        if (msg.type === 'trail_append' && Array.isArray(msg.points) && msg.points.length > 0) {
            let list = room.playerTrails.get(playerId);
            if (!list) {
                list = [];
                room.playerTrails.set(playerId, list);
            }
            const sanitized = msg.points.slice(0, 500).map((p, idx) => ({
                index: list.length + idx,
                x: Number(p.x) || 0,
                y: Number(p.y) || 0,
                z: Number(p.z) || 0,
                s: Number(p.s) || 0,
                t: Number(p.t) || 0,
                curvature: Number(p.curvature) || 0,
                h: Number(p.h) || 0,
                sat: Number(p.sat) || 0,
                light: p.light !== undefined ? Number(p.light) : 1.0,
                discontinuous: Boolean(p.discontinuous),
                isVoxel: Boolean(p.isVoxel)
            }));
            list.push(...sanitized);

            broadcastToRoom(room, {
                type: 'trail_append',
                playerId,
                points: sanitized
            }, ws);
            return;
        }

        // 4. REPLACE / TRUNCATE OWN ACTIVE TRAIL (UNDO / DELETE ACTIVE TRAIL)
        if (msg.type === 'trail_replace' && Array.isArray(msg.points)) {
            const sanitized = msg.points.map((p, idx) => ({
                index: idx,
                x: Number(p.x) || 0,
                y: Number(p.y) || 0,
                z: Number(p.z) || 0,
                s: Number(p.s) || 0,
                t: Number(p.t) || 0,
                curvature: Number(p.curvature) || 0,
                h: Number(p.h) || 0,
                sat: Number(p.sat) || 0,
                light: p.light !== undefined ? Number(p.light) : 1.0,
                discontinuous: Boolean(p.discontinuous),
                isVoxel: Boolean(p.isVoxel)
            }));
            room.playerTrails.set(playerId, sanitized);
            broadcastToRoom(room, {
                type: 'trail_replace',
                playerId,
                points: sanitized
            }, ws);
            return;
        }

        // 5. ARCHIVE TRAIL INTO SHARED GALLERY
        if (msg.type === 'archive_trail' && Array.isArray(msg.points) && msg.points.length >= 2) {
            const archiveEntry = {
                id: `TR_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                ownerId: playerId,
                ownerName: player ? player.name : playerId,
                points: msg.points
            };
            room.archivedTrails.push(archiveEntry);
            broadcastToRoom(room, {
                type: 'archive_trail',
                trail: archiveEntry
            }, ws);
            return;
        }

        // 6. DELETE ARCHIVED TRAIL
        if (msg.type === 'delete_archived_trail' && typeof msg.trailId === 'string') {
            const idx = room.archivedTrails.findIndex(t => t.id === msg.trailId);
            if (idx !== -1) {
                room.archivedTrails.splice(idx, 1);
                broadcastToRoom(room, {
                    type: 'delete_archived_trail',
                    trailId: msg.trailId
                }, ws);
            }
            return;
        }

        // 7. VOXEL LATTICE UPSERT / CLEAR
        if (msg.type === 'voxel_upsert' && Array.isArray(msg.voxels)) {
            const applied = [];
            for (const v of msg.voxels.slice(0, 1000)) {
                const vx = Math.round(Number(v.x) || 0);
                const vy = Math.round(Number(v.y) || 0);
                const vz = Math.round(Number(v.z) || 0);
                const key = `${vx},${vy},${vz}`;
                const entry = {
                    x: vx,
                    y: vy,
                    z: vz,
                    h: Number(v.h) || 0,
                    sat: Number(v.sat) || 0,
                    light: v.light !== undefined ? Number(v.light) : 1.0,
                    ownerId: playerId
                };
                room.voxels.set(key, entry);
                applied.push(entry);
            }
            if (applied.length > 0) {
                broadcastToRoom(room, {
                    type: 'voxel_upsert',
                    playerId,
                    voxels: applied
                }, ws);
            }
            return;
        }

        if (msg.type === 'voxels_replace' && Array.isArray(msg.voxels)) {
            room.voxels.clear();
            const applied = [];
            for (const v of msg.voxels) {
                const vx = Math.round(Number(v.x) || 0);
                const vy = Math.round(Number(v.y) || 0);
                const vz = Math.round(Number(v.z) || 0);
                const key = `${vx},${vy},${vz}`;
                const entry = {
                    x: vx,
                    y: vy,
                    z: vz,
                    h: Number(v.h) || 0,
                    sat: Number(v.sat) || 0,
                    light: v.light !== undefined ? Number(v.light) : 1.0,
                    ownerId: v.ownerId || playerId
                };
                room.voxels.set(key, entry);
                applied.push(entry);
            }
            broadcastToRoom(room, {
                type: 'voxels_replace',
                playerId,
                voxels: applied
            }, ws);
            return;
        }

        // 8. SHARED POLYHEDRAL & MARKED POINT TOPOLOGY SYNC
        if (msg.type === 'topology_sync' && msg.topology) {
            room.topology = {
                markedPoints: Array.isArray(msg.topology.markedPoints) ? msg.topology.markedPoints : room.topology.markedPoints,
                connections: Array.isArray(msg.topology.connections) ? msg.topology.connections : room.topology.connections,
                faces: Array.isArray(msg.topology.faces) ? msg.topology.faces : room.topology.faces,
                solids: Array.isArray(msg.topology.solids) ? msg.topology.solids : room.topology.solids,
                nextPt: Number(msg.topology.nextPt) || room.topology.nextPt
            };
            broadcastToRoom(room, {
                type: 'topology_sync',
                playerId,
                topology: room.topology
            }, ws);
            return;
        }

        // 9. SHARED HOME ANCHOR RELOCATION
        if (msg.type === 'set_home' && msg.home) {
            room.home = {
                x: Number(msg.home.x) || 0,
                y: Number(msg.home.y) || 0,
                z: Number(msg.home.z) || 0,
                t: Math.max(0, Number(msg.home.t) || 0)
            };
            if (room.topology.markedPoints[0]) {
                room.topology.markedPoints[0].x = room.home.x;
                room.topology.markedPoints[0].y = room.home.y;
                room.topology.markedPoints[0].z = room.home.z;
                room.topology.markedPoints[0].t = room.home.t;
            }
            broadcastToRoom(room, {
                type: 'set_home',
                playerId,
                home: room.home
            }, ws);
            return;
        }

        // 10. RENAME LOCAL PLAYER
        if (msg.type === 'rename_player' && player) {
            const newName = String(msg.name || '').trim().slice(0, 20);
            if (newName) {
                player.name = newName;
                broadcastToRoom(room, {
                    type: 'player_updated',
                    player
                }, null);
            }
            return;
        }

        // 11. ROOM LIVE CHAT MESSAGE
        if (msg.type === 'chat' && player) {
            const text = String(msg.text || '').trim().slice(0, 280);
            if (text) {
                const entry = {
                    id: `MSG_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                    playerId,
                    name: player.name,
                    hex: (player.palette && player.palette.hex) || '#38bdf8',
                    text,
                    ts: Date.now()
                };
                room.chatMessages.push(entry);
                if (room.chatMessages.length > 80) {
                    room.chatMessages.shift();
                }
                broadcastToRoom(room, {
                    type: 'chat',
                    message: entry
                }, null);
            }
        }
    });

    ws.on('close', () => {
        if (!ws.roomId) return;
        const room = rooms.get(ws.roomId);
        if (!room) return;
        room.players.delete(playerId);
        broadcastToRoom(room, {
            type: 'player_left',
            playerId
        }, ws);
    });
});

server.listen(PORT, () => {
    console.log(`House of Light multiplayer server running at http://localhost:${PORT}`);
});