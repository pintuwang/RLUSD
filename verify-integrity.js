// Rule 0 guard: every record in data.backup.json must still be in data.json,
// in the same position, with every original field unchanged. New fields are
// allowed. Exits 1 on any violation, so CI refuses to commit bad data.
const fs = require('fs');

const backup = JSON.parse(fs.readFileSync(process.argv[2] || 'data.backup.json'));
const data = JSON.parse(fs.readFileSync(process.argv[3] || 'data.json'));

const problems = [];
if (data.length < backup.length) problems.push(`data.json has ${data.length} records, backup has ${backup.length}`);

let fieldsChecked = 0;
backup.forEach((orig, i) => {
    const cur = data[i];
    if (!cur) return;
    for (const [k, v] of Object.entries(orig)) {
        fieldsChecked++;
        if (JSON.stringify(cur[k]) !== JSON.stringify(v)) {
            problems.push(`record ${i} (${orig.date}) field "${k}": backup ${JSON.stringify(v)} vs now ${JSON.stringify(cur[k])}`);
        }
    }
});

// Dates must stay unique and ascending (append-only, no reordering).
for (let i = 1; i < data.length; i++) {
    if (!(data[i].date > data[i - 1].date)) problems.push(`dates not strictly ascending at ${i}: ${data[i - 1].date} → ${data[i].date}`);
}

const added = data.length - backup.length;
const enriched = backup.filter((o, i) => data[i] && Object.keys(data[i]).length > Object.keys(o).length).length;
console.log(`Backup records: ${backup.length} (${backup[0].date} → ${backup.at(-1).date})`);
console.log(`data.json records: ${data.length} (+${added} new)`);
console.log(`Original fields compared: ${fieldsChecked}; original records with added chain fields: ${enriched}`);
if (problems.length) {
    console.error(`✗ INTEGRITY FAILED (${problems.length} problems):`);
    problems.slice(0, 20).forEach(p => console.error('  ' + p));
    process.exit(1);
}
console.log('✓ All original records intact: same order, same dates, same values.');
