const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');

const options = {
    cmz: { type: 'string' },
    txt: { type: 'string', multiple: true },
    out: { type: 'string' },
    frames: { type: 'string' },
    'use-existing-frames': { type: 'boolean' },
    xlsx: { type: 'boolean' },
    'node-modules': { type: 'string' },
    'legacy-encoding': { type: 'string', default: 'gb18030' },
    help: { type: 'boolean', short: 'h' },
};
const usage = 'node restore-vicon-frames.cjs --cmz workspace.cmz --txt file-or-folder [--txt more] '
    + '--out output-folder [--frames verified-frames.tsv] [--use-existing-frames] '
    + '[--xlsx [--node-modules dependency-folder]]';

function fingerprint(file) {
    const hash = createHash('sha256');
    const descriptor = fs.openSync(file, 'r');
    try {
        const buffer = Buffer.alloc(1024 * 1024);
        let length;
        while ((length = fs.readSync(descriptor, buffer, 0, buffer.length, null)) !== 0) {
            hash.update(buffer.subarray(0, length));
        }
        return hash.digest('hex');
    } finally {
        fs.closeSync(descriptor);
    }
}

function ownerKey(owner) {
    return owner.trim().replaceAll('/', '\\').toLowerCase();
}

function trialBasename(owner) {
    return path.win32.basename(owner.trim()).replace(/\.c3d$/i, '');
}

function positiveInteger(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function frameTable(file) {
    if (!file) return [];
    const [header, ...rows] = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
    if (header !== 'trial\tfirst\tcount') {
        throw new Error('Frame table header must be trial, first, count separated by tabs.');
    }
    return rows.filter(row => row.trim()).map(row => {
        const [trial, start, length, extra] = row.split('\t');
        const first = positiveInteger(start);
        const count = positiveInteger(length);
        if (!trial.trim() || !first || !count || extra !== undefined) {
            throw new Error('Invalid verified frame row: ' + row);
        }
        return { trial, first, count, source: 'verified TSV' };
    });
}

function decode(buffer, legacyEncoding) {
    const prefix = buffer.subarray(0, 3).toString('hex');
    if (prefix.startsWith('fffe') || prefix.startsWith('feff')) {
        const bigEndian = prefix.startsWith('feff');
        const data = buffer.subarray(2);
        return {
            text: (bigEndian ? Buffer.from(data).swap16() : data).toString('utf16le'),
            display: value => value,
            encode: value => {
                const bytes = Buffer.from(value, 'utf16le');
                return Buffer.concat([buffer.subarray(0, 2), bigEndian ? bytes.swap16() : bytes]);
            },
        };
    }
    const bom = prefix === 'efbbbf' ? 3 : 0;
    try {
        return {
            text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(bom)),
            display: value => value,
            encode: value => Buffer.concat([buffer.subarray(0, bom), Buffer.from(value, 'utf8')]),
        };
    } catch (error) {
        if (bom) throw error;
        const decoder = new TextDecoder(legacyEncoding, { fatal: true });
        return {
            text: buffer.toString('latin1'),
            display: value => decoder.decode(Buffer.from(value, 'latin1')),
            encode: value => Buffer.from(value, 'latin1'),
        };
    }
}

function readTxt(file, legacyEncoding) {
    const encoding = decode(fs.readFileSync(file), legacyEncoding);
    const lines = [...encoding.text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)]
        .filter(match => match[0].length)
        .map(match => ({ fields: match[1].split('\t'), ending: match[2] }));
    if (lines.length < 6 || lines[4].fields[0].trim().toUpperCase() !== 'ITEM') {
        throw new Error('Expected a Visual3D TXT with a five-line header and ITEM.');
    }
    const ownerAt = lines[0].fields.findIndex((value, index) => index > 0 && value.trim());
    if (ownerAt < 1) throw new Error('No C3D path in the first header row.');
    const rawOwner = lines[0].fields[ownerAt];
    const owner = encoding.display(rawOwner).trim();
    const owners = lines[0].fields.slice(1).filter(value => value.trim())
        .map(value => ownerKey(encoding.display(value)));
    if (!/\.c3d$/i.test(owner) || new Set(owners).size !== 1) {
        throw new Error('Expected one C3D trial per TXT.');
    }
    const basename = trialBasename(owner);
    if (!basename || /[<>:"/\\|?*\x00-\x1f]|[ .]$/.test(basename)
        || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(basename)) {
        throw new Error('The trial name cannot be used as a Windows filename.');
    }

    let dataEnd = lines.length;
    while (dataEnd > 5 && lines[dataEnd - 1].fields.every(value => value === '')) dataEnd--;
    const rows = lines.slice(5, dataEnd);
    const names = lines[1].fields;
    const width = names.length;
    if (width < 2 || lines.slice(0, 5).some(line => line.fields.length !== width)) {
        throw new Error('The Visual3D header rows have inconsistent column counts.');
    }
    if (!rows.length || rows.some((line, index) =>
        positiveInteger(line.fields[0]) !== index + 1 || line.fields.length > width)) {
        throw new Error('Expected consecutive ITEM values 1 through the final row.');
    }
    const namedColumns = name => names.flatMap((label, index) =>
        index > 0 && label.trim().toUpperCase() === name ? [index] : []);
    const frameColumns = namedColumns('VICON_FRAME');
    if (frameColumns.length > 1) throw new Error('Multiple VICON_FRAME columns.');
    const starts = namedColumns('ORIGINAL_FIRST_FRAME');
    if (starts.length > 1) throw new Error('Multiple ORIGINAL_FIRST_FRAME columns.');
    return { file, owner, rawOwner, basename, lines, rows, encoding,
        frameColumn: frameColumns[0] ?? -1, originalFirstColumn: starts[0] ?? -1 };
}

function resolveRange(trial, sources, useExistingFrames) {
    let matching = sources.filter(row => ownerKey(row.trial) === ownerKey(trial.owner));
    if (!matching.length) {
        matching = sources.filter(row => trialBasename(row.trial).toLowerCase() === trial.basename.toLowerCase());
        if (new Set(matching.map(row => ownerKey(row.trial))).size > 1) {
            throw new Error('Multiple candidate C3D paths share the trial name.');
        }
    }
    if (matching.length) {
        const first = matching[0];
        if (matching.some(row => row.first !== first.first || row.count !== first.count)) {
            throw new Error('Verified frame sources disagree.');
        }
        if (trial.rows.length !== first.count) {
            throw new Error(`TXT has ${trial.rows.length} rows, verified trial has ${first.count}.`);
        }
        return first;
    }
    if (trial.originalFirstColumn >= 0) {
        const values = trial.rows.map(row => row.fields[trial.originalFirstColumn]?.trim()).filter(Boolean);
        const first = positiveInteger(values[0]);
        if (!first || values.some(value => positiveInteger(value) !== first)) {
            throw new Error('ORIGINAL_FIRST_FRAME is missing or inconsistent in the TXT.');
        }
        return { first, count: trial.rows.length, source: 'TXT ORIGINAL_FIRST_FRAME' };
    }
    if (useExistingFrames && trial.frameColumn >= 0) {
        const first = positiveInteger(trial.rows[0].fields[trial.frameColumn]);
        if (first && trial.rows.every((row, index) =>
            positiveInteger(row.fields[trial.frameColumn]) === first + index)) {
            return { first, count: trial.rows.length, source: 'TXT VICON_FRAME' };
        }
    }
    throw new Error('No verified original first frame for this trial.');
}

function render(trial, range) {
    const headers = [trial.rawOwner, 'VICON_FRAME', 'DERIVED', 'PROCESSED', '0'];
    const lines = trial.lines.map((line, index) => {
        if (index >= trial.rows.length + 5 || (index < 5 && trial.frameColumn >= 0)) {
            return line.fields.join('\t') + line.ending;
        }
        const fields = [...line.fields];
        const value = index < 5 ? headers[index] : String(range.first + index - 5);
        if (trial.frameColumn < 0) fields.splice(1, 0, value);
        else {
            while (fields.length <= trial.frameColumn) fields.push('');
            fields[trial.frameColumn] = value;
        }
        return fields.join('\t') + line.ending;
    });
    return trial.encoding.encode(lines.join(''));
}

function writeNewFile(destination, bytes) {
    if (fs.existsSync(destination)) {
        if (fs.readFileSync(destination).equals(bytes)) return 'already current';
        throw new Error('Destination already contains different data: ' + destination);
    }
    const staged = destination + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(staged, bytes, { flag: 'wx' });
    try {
        fs.copyFileSync(staged, destination, fs.constants.COPYFILE_EXCL);
    } finally {
        fs.unlinkSync(staged);
    }
    return 'created';
}

function listInputs(inputs) {
    const files = inputs.flatMap(item => {
        const absolute = path.resolve(item);
        if (fs.statSync(absolute).isDirectory()) {
            return fs.readdirSync(absolute, { withFileTypes: true })
                .filter(entry => entry.isFile() && /\.txt$/i.test(entry.name))
                .map(entry => path.join(absolute, entry.name));
        }
        if (!/\.txt$/i.test(absolute)) throw new Error('Expected a TXT file: ' + absolute);
        return [absolute];
    });
    return [...new Set(files)].sort();
}

function exportWorkbooks(trials, output, values) {
    const directory = path.join(output, 'XLSX');
    if (!trials.length) return { directory, written: [], skipped: [] };
    const temporaryRoot = fs.realpathSync(os.tmpdir());
    const scratch = fs.mkdtempSync(path.join(temporaryRoot, 'vicon-frame-xlsx-'));
    const modulesLink = path.join(scratch, 'node_modules');
    let linked = false;
    try {
        let worker = path.join(__dirname, 'export-xlsx.mjs');
        if (values['node-modules']) {
            const dependencies = fs.realpathSync(values['node-modules']);
            if (!fs.statSync(dependencies).isDirectory()) {
                throw new Error('Expected a Node.js dependency directory.');
            }
            fs.symlinkSync(dependencies, modulesLink, process.platform === 'win32' ? 'junction' : 'dir');
            linked = true;
            const localWorker = path.join(scratch, 'export-xlsx.mjs');
            fs.copyFileSync(worker, localWorker);
            worker = localWorker;
        }

        const request = path.join(scratch, 'request.json');
        const report = path.join(scratch, 'report.json');
        fs.writeFileSync(request, JSON.stringify({
            trials, directory, scratch, report, reader: __filename,
            legacyEncoding: values['legacy-encoding'],
        }));
        const child = spawnSync(process.execPath, [worker, request], {
            encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true,
        });
        if (child.error) throw child.error;
        if (!fs.existsSync(report)) {
            throw new Error(child.stderr.trim() || child.stdout.trim() || 'Excel export exited before producing a report.');
        }
        return JSON.parse(fs.readFileSync(report, 'utf8'));
    } catch (error) {
        return { directory, written: [], skipped: trials.map(trial => ({ input: trial.output, reason: error.message })) };
    } finally {
        if (linked) fs.unlinkSync(modulesLink);
        if (path.dirname(fs.realpathSync(scratch)) === temporaryRoot) {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
    }
}

function main() {
    const { values } = parseArgs({ options });
    if (values.help) return console.log(usage);
    if (!values.cmz || !values.txt?.length || !values.out) throw new Error(usage);
    if (!/\.cmz$/i.test(values.cmz)) throw new Error('Expected a CMZ workspace.');
    const digest = fingerprint(values.cmz);
    const sources = frameTable(values.frames);
    const localCatalog = path.join(__dirname, '../references/s04-verified-frames.json');
    if (fs.existsSync(localCatalog)) {
        const known = JSON.parse(fs.readFileSync(localCatalog, 'utf8'));
        if (digest === known.cmzSha256) {
            sources.push(...known.trials.map(row => ({ ...row, source: 'verified S04 CMZ' })));
        }
    }

    const inputs = listInputs(values.txt);
    if (!inputs.length) throw new Error('No TXT files found.');
    const output = path.resolve(values.out);
    const destinations = new Map();
    const skipped = [];
    const plans = [];
    for (const file of inputs) {
        try {
            const trial = readTxt(file, values['legacy-encoding']);
            const destination = path.join(output, trial.basename + '.txt');
            const key = ownerKey(destination);
            destinations.set(key, (destinations.get(key) ?? 0) + 1);
            plans.push({ trial, destination, key });
        } catch (error) {
            skipped.push({ input: file, reason: error.message });
        }
    }
    const written = [];
    for (const { trial, destination, key } of plans) {
        try {
            if (destinations.get(key) > 1) throw new Error('Multiple inputs would have the same output filename.');
            if (ownerKey(trial.file) === key) throw new Error('Choose a separate output directory.');
            const range = resolveRange(trial, sources, values['use-existing-frames']);
            if (!Number.isSafeInteger(range.first + range.count - 1)) {
                throw new Error('The frame range is too large.');
            }
            fs.mkdirSync(output, { recursive: true });
            const status = writeNewFile(destination, render(trial, range));
            written.push({ input: trial.file, output: destination, status, source: range.source,
                first: range.first, last: range.first + range.count - 1, count: range.count });
        } catch (error) {
            skipped.push({ input: trial.file, reason: error.message });
        }
    }
    const report = { cmz: path.resolve(values.cmz), written, skipped };
    if (values.xlsx) report.xlsx = exportWorkbooks(written, output, values);
    console.log(JSON.stringify(report, null, 2));
    if (skipped.length || report.xlsx?.skipped.length) process.exitCode = 1;
}

module.exports = { readTxt };

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 2;
    }
}
