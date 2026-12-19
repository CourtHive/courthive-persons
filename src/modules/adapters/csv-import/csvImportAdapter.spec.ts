// Tests for CsvImportAdapter's CSV parser and roster reader. Uses a
// fixture written into the OS temp directory so the test stays
// hermetic and doesn't depend on a committed fixture file path.

import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { CsvImportAdapter, parseCsv, rowsToFragments } from './csvImportAdapter';

describe('CsvImportAdapter / parseCsv', () => {
  it('parses a simple header + two rows', () => {
    const csv = 'externalId,familyName,givenName,dob,sex\nU-1,Smith,Alice,2000-01-01,F\nU-2,Roe,John,1999-05-04,M\n';
    const rows = parseCsv(csv);
    expect(rows).toEqual([
      ['externalId', 'familyName', 'givenName', 'dob', 'sex'],
      ['U-1', 'Smith', 'Alice', '2000-01-01', 'F'],
      ['U-2', 'Roe', 'John', '1999-05-04', 'M'],
    ]);
  });

  it('handles quoted fields with embedded commas and doubled-quote escapes', () => {
    const csv = 'externalId,name\n"U-1","Doe, Jane"\n"U-2","O""Brien"\n';
    const rows = parseCsv(csv);
    expect(rows[1]).toEqual(['U-1', 'Doe, Jane']);
    expect(rows[2]).toEqual(['U-2', 'O"Brien']);
  });

  it('handles CRLF line endings', () => {
    const csv = 'a,b\r\n1,2\r\n3,4\r\n';
    const rows = parseCsv(csv);
    expect(rows).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });
});

describe('CsvImportAdapter / rowsToFragments', () => {
  it('maps header aliases to canonical PersonFragment fields', () => {
    const rows = [
      ['externalId', 'familyName', 'givenName', 'DOB', 'gender', 'nationality', 'tennisId'],
      ['U-1', 'Smith', 'Alice', '2000-01-01', 'F', 'USA', 'TID-1'],
    ];
    const fragments = rowsToFragments(rows);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]).toEqual({
      externalId: 'U-1',
      standardFamilyName: 'Smith',
      standardGivenName: 'Alice',
      birthDate: '2000-01-01',
      sex: 'F',
      nationalityCode: 'USA',
      tennisId: 'TID-1',
    });
  });

  it('skips rows without externalId', () => {
    const rows = [
      ['externalId', 'familyName'],
      ['', 'NoId'],
      ['U-2', 'HasId'],
    ];
    const fragments = rowsToFragments(rows);
    expect(fragments).toHaveLength(1);
    expect(fragments[0].externalId).toBe('U-2');
  });

  it('drops unknown header columns silently', () => {
    const rows = [
      ['externalId', 'mystery', 'familyName'],
      ['U-1', 'ignore-me', 'Smith'],
    ];
    const fragments = rowsToFragments(rows);
    expect(fragments[0]).toEqual({ externalId: 'U-1', standardFamilyName: 'Smith' });
  });
});

describe('CsvImportAdapter / readAll', () => {
  let tmpPath: string;

  beforeEach(async () => {
    tmpPath = join(tmpdir(), `csv-import-${Date.now()}-${Math.random().toString(36).slice(2)}.csv`);
  });

  afterEach(async () => {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
  });

  it('reads a roster file and returns PersonFragments', async () => {
    const adapter = new CsvImportAdapter();
    await fs.writeFile(
      tmpPath,
      'externalId,familyName,givenName,dob,sex\nU-1,Smith,Alice,2000-01-01,F\nU-2,Roe,John,1999-05-04,M\n',
      'utf8',
    );
    const fragments = await adapter.readAll(tmpPath);
    expect(fragments).toHaveLength(2);
    expect(fragments[0].externalId).toBe('U-1');
    expect(fragments[1].externalId).toBe('U-2');
  });

  it('pullRoster yields one fragment per data row', async () => {
    const adapter = new CsvImportAdapter();
    await fs.writeFile(
      tmpPath,
      'externalId,familyName,givenName\nU-A,Alpha,Anne\nU-B,Beta,Bob\n',
      'utf8',
    );
    const yielded: string[] = [];
    for await (const fragment of adapter.pullRoster(new Date(), undefined, { filePath: tmpPath })) {
      yielded.push(fragment.externalId);
    }
    expect(yielded).toEqual(['U-A', 'U-B']);
  });

  it('reports the expected capabilities', () => {
    const adapter = new CsvImportAdapter();
    expect(adapter.provider).toBe('CSV_IMPORT');
    expect(adapter.capabilities).toEqual(['pullRoster']);
  });
});
