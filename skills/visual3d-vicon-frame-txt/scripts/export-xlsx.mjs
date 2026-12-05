import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FileBlob, SpreadsheetFile, Workbook } from '@oai/artifact-tool';

const request = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
const { default: { readTxt } } = await import(pathToFileURL(request.reader).href);
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function spreadsheetNumber(text) {
    const trimmed = text.trim();
    if (!numeric.test(trimmed)) return text;
    const digits = trimmed.split(/[eE]/)[0].replace(/\D/g, '').replace(/^0+|0+$/g, '');
    const number = Number(trimmed);
    return digits.length <= 15 && Number.isFinite(number) && (number !== 0 || !digits)
        ? number : text;
}

function matrixFor(table, verified) {
    const width = table.lines[1].fields.length;
    if (table.frameColumn < 1 || table.rows.length !== verified.count) {
        throw new Error('The restored TXT has an unexpected frame column or row count.');
    }
    const lines = table.lines.slice(0, 5 + table.rows.length);
    return lines.map((line, row) => Array.from({ length: width }, (_, column) => {
        const field = line.fields[column];
        if (field == null || field === '') return null;
        const text = table.encoding.display(field);
        if (row < 5) return text;
        const value = spreadsheetNumber(text);
        if (column === table.frameColumn && value !== verified.first + row - 5) {
            throw new Error('The restored TXT no longer matches the verified frame range.');
        }
        return value;
    }));
}

function sameTable(sheet, matrix) {
    const range = sheet.getUsedRange(true);
    const values = range?.values;
    if (!values || values.length !== matrix.length || values[0]?.length !== matrix[0].length) return false;
    return !range.formulas.some(row => row.some(Boolean))
        && matrix.every((row, i) => row.every((value, j) => (values[i][j] ?? null) === value));
}

async function verifyFile(file, matrix) {
    const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(file));
    const sheets = workbook.worksheets.items;
    return sheets.length === 1 && sheets[0].name === 'Data' && sameTable(sheets[0], matrix);
}

async function exists(file) {
    try {
        await fs.access(file);
        return true;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return false;
    }
}

async function writeWorkbook(name, matrix, frameColumn) {
    const target = path.join(request.directory, name);
    if (await exists(target)) {
        if (await verifyFile(target, matrix)) return { output: target, status: 'already current' };
        throw new Error('Destination already contains a different workbook: ' + target);
    }
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add('Data');
    const rows = matrix.length;
    const columns = matrix[0].length;
    const range = sheet.getRangeByIndexes(0, 0, rows, columns);
    range.values = matrix.map(row => row.map(value =>
        typeof value === 'string' && value.startsWith('=') ? "'" + value : value));
    range.format.font = { name: 'Arial', size: 10, color: '#203040' };
    range.format.columnWidth = 17.5;
    sheet.getRange('A1:A5').format.columnWidth = 9;
    const header = sheet.getRangeByIndexes(0, 0, 5, columns);
    header.format.fill = '#EAF0F5';
    header.format.verticalAlignment = 'center';
    const paths = sheet.getRangeByIndexes(0, 0, 1, columns);
    paths.format.wrapText = true;
    paths.format.rowHeight = 62;
    sheet.getRangeByIndexes(1, 0, 1, columns).format.font.bold = true;
    sheet.getRangeByIndexes(4, 0, 1, columns).format.font.bold = true;
    sheet.getRangeByIndexes(5, 0, rows - 5, 1).setNumberFormat('0');
    sheet.getRangeByIndexes(5, frameColumn, rows - 5, 1).setNumberFormat('0');
    sheet.showGridLines = false;
    sheet.freezePanes.freezeRows(5);
    workbook.recalculate();

    const stage = path.join(request.scratch, name);
    const file = await SpreadsheetFile.exportXlsx(workbook);
    await file.save(stage);
    if (!(await verifyFile(stage, matrix))) {
        throw new Error('Saved workbook values differ from the restored TXT.');
    }
    await fs.mkdir(request.directory, { recursive: true });
    await fs.copyFile(stage, target, constants.COPYFILE_EXCL);
    return { output: target, status: 'created' };
}

const written = [];
const skipped = [];
for (const trial of request.trials) {
    try {
        const table = readTxt(trial.output, request.legacyEncoding);
        const matrix = matrixFor(table, trial);
        const name = path.basename(trial.output, path.extname(trial.output)) + '.xlsx';
        const result = await writeWorkbook(name, matrix, table.frameColumn);
        written.push({ input: trial.output, ...result, count: trial.count, first: trial.first, last: trial.last });
    } catch (error) {
        skipped.push({ input: trial.output, reason: error.message });
    }
}
await fs.writeFile(request.report, JSON.stringify({ directory: request.directory, written, skipped }));
