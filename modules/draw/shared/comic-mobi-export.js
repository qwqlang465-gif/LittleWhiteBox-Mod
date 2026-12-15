// Pure-JS PalmDOC/MOBI comic floor exporter ported from MangaTai 1.3.1.

function concatUint8Arrays(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

function makeBuffer(size) {
    const b = new Uint8Array(size);
    return { b, v: new DataView(b.buffer) };
}

/**
 * Pack an ordered list of image Uint8Arrays (PNG/JPEG/WebP) into a standards-compliant .mobi Uint8Array.
 * @param {Uint8Array[]} images
 * @param {string} title
 * @returns {Uint8Array}
 */
export function buildFloorMobi(images, title = 'comic') {
    if (!Array.isArray(images) || images.length === 0) {
        throw new Error('没有可导出的漫画图片');
    }
    const enc = new TextEncoder();
    const bytes = s => enc.encode(s);
    const safeTitle = String(title || 'comic').replace(/[<>&"]/g, '');
    const html = bytes(
        `<html><head><title>${safeTitle}</title></head><body>`
        + images.map((_, i) => `<p height="0" width="0" align="center"><img recindex="${String(i + 1).padStart(5, '0')}"/></p><mbp:pagebreak/>`).join('')
        + '</body></html>',
    );
    const textRecords = [];
    for (let pos = 0; pos < html.length; pos += 4096) {
        textRecords.push(html.subarray(pos, Math.min(pos + 4096, html.length)));
    }
    const titleBytes = bytes(String(title || 'comic'));
    const exthItems = [
        [503, titleBytes],
        [504, bytes('horizontal-rl')],
        [524, bytes('zh')],
    ];
    let exthLen = 12;
    for (const [, val] of exthItems) exthLen += 8 + val.length;
    const exthPad = (4 - (exthLen % 4)) % 4;
    const exth = makeBuffer(exthLen + exthPad);
    exth.b.set(bytes('EXTH'), 0);
    exth.v.setUint32(4, exthLen);
    exth.v.setUint32(8, exthItems.length);
    let exthPos = 12;
    for (const [type, val] of exthItems) {
        exth.v.setUint32(exthPos, type);
        exth.v.setUint32(exthPos + 4, 8 + val.length);
        exth.b.set(val, exthPos + 8);
        exthPos += 8 + val.length;
    }

    const palmDoc = makeBuffer(16);
    palmDoc.v.setUint16(0, 1); // no compression
    palmDoc.v.setUint32(4, html.length);
    palmDoc.v.setUint16(8, textRecords.length);
    palmDoc.v.setUint16(10, 4096);

    const mobi = makeBuffer(232);
    const nameOffset = 16 + 232 + exth.b.length;
    mobi.b.set(bytes('MOBI'), 0);
    mobi.v.setUint32(4, 232);
    mobi.v.setUint32(8, 2); // Mobipocket book
    mobi.v.setUint32(12, 65001); // UTF-8
    mobi.v.setUint32(16, (Math.random() * 0xffffffff) >>> 0);
    mobi.v.setUint32(20, 6);
    for (let k = 24; k < 64; k += 4) mobi.v.setUint32(k, 0xffffffff);
    mobi.v.setUint32(64, 1 + textRecords.length); // first non-book index
    mobi.v.setUint32(68, nameOffset);
    mobi.v.setUint32(72, titleBytes.length);
    mobi.v.setUint32(76, 0x0804); // zh-CN
    mobi.v.setUint32(88, 6);
    mobi.v.setUint32(92, 1 + textRecords.length); // first image index
    for (let k = 96; k < 112; k += 4) mobi.v.setUint32(k, 0xffffffff);
    mobi.v.setUint32(112, 0x40); // EXTH flag
    mobi.v.setUint32(152, 0xffffffff);
    mobi.v.setUint32(156, 0xffffffff);
    mobi.v.setUint16(178, 1);
    mobi.v.setUint32(180, 0xffffffff);
    mobi.v.setUint32(184, 0xffffffff);
    mobi.v.setUint32(208, 0xffffffff);
    mobi.v.setUint32(224, 0xffffffff);

    const record0 = concatUint8Arrays([palmDoc.b, mobi.b, exth.b, titleBytes, new Uint8Array(2)]);
    const flis = concatUint8Arrays([bytes('FLIS'), new Uint8Array([0, 0, 0, 8, 0, 65, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 0, 1, 0, 3, 0, 0, 0, 3, 0, 0, 0, 1, 255, 255, 255, 255])]);
    const fcis = makeBuffer(44);
    fcis.b.set(bytes('FCIS'), 0);
    fcis.v.setUint32(4, 20);
    fcis.v.setUint32(8, 16);
    fcis.v.setUint32(12, 1);
    fcis.v.setUint32(20, html.length);
    fcis.v.setUint32(28, 32);
    fcis.v.setUint32(32, 8);
    fcis.v.setUint16(36, 1);
    fcis.v.setUint16(38, 1);
    const eof = new Uint8Array([0xe9, 0x8e, 0x0d, 0x0a]);
    const records = [record0, ...textRecords, ...images, flis, fcis.b, eof];

    const pdb = makeBuffer(78 + records.length * 8 + 2);
    const pdbName = bytes(String(title || 'comic').replace(/[^\x20-\x7e]/g, '_')).subarray(0, 31);
    pdb.b.set(pdbName, 0);
    const now = Math.floor(Date.now() / 1000) + 2082844800;
    pdb.v.setUint32(36, now);
    pdb.v.setUint32(40, now);
    pdb.b.set(bytes('BOOKMOBI'), 60);
    pdb.v.setUint16(76, records.length);

    let offset = pdb.b.length;
    for (let i = 0; i < records.length; i++) {
        pdb.v.setUint32(78 + i * 8, offset);
        pdb.v.setUint32(78 + i * 8 + 4, i * 2);
        offset += records[i].length;
    }
    return concatUint8Arrays([pdb.b, ...records]);
}

export async function imageSrcToUint8Array(src) {
    const url = String(src || '').trim();
    if (!url) throw new Error('图片地址为空');
    const dataMatch = url.match(/^data:[^;]+;base64,(.+)$/i);
    if (dataMatch) {
        const bin = atob(dataMatch[1]);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`读取图片失败 (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
}

export function triggerMobiDownload(mobiBytes, filename = 'comic.mobi') {
    const blob = new Blob([mobiBytes], { type: 'application/x-mobipocket-ebook' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename.endsWith('.mobi') ? filename : `${filename}.mobi`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        try { a.remove(); } catch (err) { console.warn('[MOBI] remove link failed', err); }
        URL.revokeObjectURL(url);
    }, 1000);
}
