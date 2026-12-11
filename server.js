// Servidor de CupLink: une al mando y al puente que usan el mismo codigo de sala.
// No necesita instalar ninguna libreria.
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const rooms = new Map(); // sala -> { pad, bridge, screen, view }
const PEER = { pad: 'bridge', bridge: 'pad', screen: 'view', view: 'screen' };

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Servidor CupLink funcionando');
});

function frame(opcode, data) {
  const len = data.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.from([0x80 | opcode, 126, len >> 8, len & 255]);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeUInt32BE(len, 6);
  }
  return Buffer.concat([head, data]);
}

function write(sock, opcode, data) {
  if (sock && !sock.destroyed && sock.writable) sock.write(frame(opcode, data));
}

const sendJson = (sock, obj) => write(sock, 1, Buffer.from(JSON.stringify(obj)));

server.on('upgrade', (req, sock) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const room = (q.get('room') || '').toUpperCase();
  const role = q.get('role');
  const key = req.headers['sec-websocket-key'];
  if (!key || !/^[A-Z0-9]{4,12}$/.test(room) || !Object.hasOwn(PEER, role)) {
    sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
    'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);                       // menos retraso en los botones
  sock.setTimeout(60000, () => sock.destroy()); // la app manda ping cada 20 s

  const other = PEER[role];
  if (!rooms.has(room)) rooms.set(room, {});
  const r = rooms.get(room);

  if (r[role]) {                               // entro otro con el mismo papel
    const code = Buffer.alloc(2);
    code.writeUInt16BE(4000);
    write(r[role], 8, code);
    r[role].end();
  }
  r[role] = sock;
  sendJson(sock, { t: 'peer', role: other, online: !!r[other] });
  sendJson(r[other], { t: 'peer', role, online: true });
  console.log(`entra ${role} en sala ${room}`);

  let buf = Buffer.alloc(0);
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 15;
      let len = buf[1] & 127;
      let pos = 2;
      if (!(buf[1] & 128)) return sock.destroy();
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        pos = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        pos = 10;
      }
      // solo quien transmite la pantalla puede mandar mensajes grandes
      if (len > (role === 'screen' ? 1000000 : 1024)) return sock.destroy();
      if (buf.length < pos + 4 + len) return;
      const mask = buf.subarray(pos, pos + 4);
      const data = Buffer.from(buf.subarray(pos + 4, pos + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(pos + 4 + len);

      if ((opcode === 1 || opcode === 2) && r[role] === sock) write(r[other], opcode, data); // reenviar
      else if (opcode === 9) write(sock, 10, data);                  // ping -> pong
      else if (opcode === 8) { write(sock, 8, data); sock.end(); }   // cerrar
    }
  });

  sock.on('error', () => sock.destroy());
  sock.on('close', () => {
    if (r[role] !== sock) return;
    delete r[role];
    sendJson(r[other], { t: 'peer', role, online: false });
    if (!r.pad && !r.bridge && !r.screen && !r.view) rooms.delete(room);
    console.log(`sale ${role} de sala ${room}`);
  });
});

server.listen(PORT, () => console.log('CupLink en el puerto ' + PORT));
