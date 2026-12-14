import * as SQLite from 'expo-sqlite';

let db: SQLite.SQLiteDatabase;

/**
 * Groups an exercise can work; drives which exercises fatigue each other.
 *
 * An exercise stores several of these, comma-separated, because a squat
 * leaves neither the quads nor the glutes fresh and a later hamstring
 * exercise should know that.
 */
export const MUSCLE_GROUPS = [
  'chest', 'back', 'lower_back', 'shoulders',
  'biceps', 'triceps',
  'quads', 'hamstrings', 'glutes', 'calves', 'adductors',
  'core', 'cardio', 'other',
] as const;
export type MuscleGroup = typeof MUSCLE_GROUPS[number];

/** Older single-group values, kept readable by expanding them. */
const LEGACY_GROUPS: Record<string, string> = {
  legs: 'quads,hamstrings,glutes',
  arms: 'biceps,triceps',
};

const DEFAULT_MUSCLE_GROUPS: Record<string, string> = {
  // Built-in exercises
  'Bench Press':      'chest,shoulders,triceps',
  'Squat':            'quads,glutes',
  'Deadlift':         'lower_back,hamstrings,glutes',
  'Overhead Press':   'shoulders,triceps',
  'Pull-Up':          'back,biceps',
  'Barbell Row':      'back,biceps',
  'Bicep Curl':       'biceps',
  'Tricep Pushdown':  'triceps',
  'Leg Press':        'quads,glutes',
  'Lat Pulldown':     'back,biceps',

  // The user's own exercises
  'Adduktorenmaschine': 'adductors',
  'Abduktorenmaschine': 'glutes',
  'Brustpresse':      'chest,triceps',
  'Bulgarian Split Squat': 'quads,glutes',
  'Butterfly':         'chest',
  'Beinheben am Barren':      'core',
  'Copenhagen Plank':  'core,adductors',
  'Hammercurl':       'biceps',
  'Knieheben hängend': 'core',
  'Beinheben hängend': 'core',
  'Füße zur Stange':   'core',
  'Beinstrecker':     'quads',
  'Beinbeuger liegend':           'hamstrings',
  'Reverse Butterfly': 'shoulders',
  'Kabelrudern eng':   'back,biceps',
  'Rückenstrecker':   'lower_back',
  'SZ-Curl':         'biceps',
  'Beinbeuger sitzend':   'hamstrings',
  'Seitheben':         'shoulders',
  'Keiser Squat':     'quads,glutes',
  'Wadenheben exzentrisch':  'calves',
};

/**
 * An extra number an exercise records beyond reps and load — peak power on a
 * Keiser, an RPE, a heart rate. Defined per exercise and stored per set, so
 * every exercise can have as many as it needs without new columns.
 */
export type ExtraField = { id: string; label: string; unit: string };

export function parseExtraFields(raw: string | null): ExtraField[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(f => f && f.id && f.label) : [];
  } catch {
    return [];   // never let malformed data break the workout screen
  }
}

export function parseExtras(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function getDb() {
  if (!db) {
    db = await SQLite.openDatabaseAsync('liftbook.db');
  }
  return db;
}

/** Runs a one-off data fix exactly once per device, then records it. */
async function runOnce(
  db: SQLite.SQLiteDatabase,
  key: string,
  work: () => Promise<void>,
): Promise<void> {
  const done = await db.getFirstAsync<{ key: string }>(
    'SELECT key FROM applied_migrations WHERE key = ?', key,
  );
  if (done) return;
  await work();
  await db.runAsync('INSERT OR IGNORE INTO applied_migrations (key) VALUES (?)', key);
}

export async function initDb() {
  const db = await getDb();

  // Run each statement separately – more reliable across expo-sqlite versions
  await db.execAsync('PRAGMA journal_mode = WAL;');
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS exercises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      is_custom INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS workouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL
    );
  `);
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS sets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workout_id INTEGER NOT NULL,
      exercise_name TEXT NOT NULL,
      set_number INTEGER NOT NULL,
      reps TEXT NOT NULL,
      weight TEXT NOT NULL,
      FOREIGN KEY (workout_id) REFERENCES workouts(id) ON DELETE CASCADE
    );
  `);

  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS template_exercises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      template_id INTEGER NOT NULL,
      exercise_name TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      FOREIGN KEY (template_id) REFERENCES templates(id) ON DELETE CASCADE
    );
  `);

  // Migration: add tracking_type column if missing
  try {
    await db.execAsync(`ALTER TABLE exercises ADD COLUMN tracking_type TEXT DEFAULT 'weight_reps';`);
  } catch { /* column already exists */ }

  // Migration: add per-exercise rest time (nullable = use global setting)
  try {
    await db.execAsync(`ALTER TABLE exercises ADD COLUMN rest_time INTEGER DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Migration: add left/right side tracking flag to exercises
  try {
    await db.execAsync(`ALTER TABLE exercises ADD COLUMN has_sides INTEGER DEFAULT 0;`);
  } catch { /* column already exists */ }

  // Migration: add side column to sets for L/R tracking
  try {
    await db.execAsync(`ALTER TABLE sets ADD COLUMN side TEXT DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Migration: muscle group per exercise, for context-aware comparison
  try {
    await db.execAsync(`ALTER TABLE exercises ADD COLUMN muscle_group TEXT DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Migration: position of an exercise within its workout.
  // Older rows stay NULL and fall back to insertion order (MIN(sets.id)).
  try {
    await db.execAsync(`ALTER TABLE sets ADD COLUMN exercise_order INTEGER DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Migration: the exercise this one is swapped with when a plan offers a
  // choice — pull-ups instead of a lat pulldown, and so on. Stored on both
  // entries so the switch works whichever one the plan happens to list.
  try {
    await db.execAsync(`ALTER TABLE exercises ADD COLUMN alternative TEXT DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Migration: a free-text note per plan — set and rep prescriptions, which
  // belong to the plan rather than to any exercise on its own
  try {
    await db.execAsync(`ALTER TABLE templates ADD COLUMN notes TEXT DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Migration: a free-text note per exercise — machine settings and cues that
  // belong to the exercise itself, not to any one workout
  try {
    await db.execAsync(`ALTER TABLE exercises ADD COLUMN notes TEXT DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Migration: user-defined extra fields, as JSON so any number of them fit
  try {
    await db.execAsync(`ALTER TABLE exercises ADD COLUMN extra_fields TEXT DEFAULT NULL;`);
  } catch { /* column already exists */ }
  try {
    await db.execAsync(`ALTER TABLE sets ADD COLUMN extras TEXT DEFAULT NULL;`);
  } catch { /* column already exists */ }

  // Tracks one-off data fixes so they never run twice
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS applied_migrations (
      key TEXT PRIMARY KEY,
      applied_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Tidy up names that were typed in a mix of languages and spellings.
  // Runs before anything keyed by name, so everything below sees the new ones.
  await runOnce(db, 'rename-german-1', async () => {
    const renames: Record<string, string> = {
      'Brust Presse':     'Brustpresse',
      'Bulgarien squat':  'Bulgarische Kniebeuge',
      'Captainchair':     'Beinheben am Barren',
      'Hammer curl':      'Hammercurl',
      'Leg extention':    'Beinstrecker',
      'Legcurl':          'Beinbeuger liegend',
      'Rücken Strecker':  'Rückenstrecker',
      'SZ Bizeps':        'SZ-Curl',
      'Seated leg curl':  'Beinbeuger sitzend',
      'Squat Air':        'Air Squat',
      'Wade exzentrisch': 'Wadenheben exzentrisch',
    };
    for (const [from, to] of Object.entries(renames)) {
      try {
        await renameExercise(from, to);
      } catch {
        // Target name already taken — leave the entry alone rather than
        // risking two exercises collapsing into one by accident
      }
    }
  });

  // Calisthenics progressions are separate exercises rather than one entry
  // with a difficulty setting: the range of motion genuinely differs, and
  // twelve knee raises are not a weaker version of three toes-to-bar.
  await runOnce(db, 'calisthenics-progression-1', async () => {
    try {
      // Legs are pulled all the way to the bar, so the history belongs to the
      // hardest step rather than to the entry point of the progression
      await renameExercise('Klimmzug crunch', 'Füße zur Stange');
    } catch { /* already renamed or the name is taken */ }

    try {
      await renameExercise('Air Squat', 'Kniebeuge ohne Gewicht');
    } catch { /* already renamed or the name is taken */ }

    // The two easier steps, so the progression can be logged from the start
    for (const name of ['Knieheben hängend', 'Beinheben hängend']) {
      await db.runAsync(
        `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type)
         VALUES (?, 0, 'core', 'bodyweight')`,
        name,
      );
    }

    // All three are done against body weight, not against a loaded bar
    for (const name of ['Knieheben hängend', 'Beinheben hängend', 'Füße zur Stange']) {
      await db.runAsync(
        "UPDATE exercises SET tracking_type = 'bodyweight' WHERE name = ?", name,
      );
    }
  });

  // Expand the old single-group values into the finer-grained ones
  for (const [legacy, expanded] of Object.entries(LEGACY_GROUPS)) {
    await db.runAsync(
      'UPDATE exercises SET muscle_group = ? WHERE muscle_group = ?',
      expanded, legacy,
    );
  }

  // Give exercises a sensible group; never overwrite a choice already made
  for (const [name, group] of Object.entries(DEFAULT_MUSCLE_GROUPS)) {
    await db.runAsync(
      'UPDATE exercises SET muscle_group = ? WHERE name = ? AND muscle_group IS NULL',
      group, name,
    );
  }

  // Clean-up the user asked for: two unusable entries, one duplicate merged
  await runOnce(db, 'cleanup-2026-08', async () => {
    await deleteExerciseCompletely('Awards leg curl');
    await deleteExerciseCompletely('Cope Hagen  Oma   k rechts');
    // Same entry, whatever whitespace it was actually stored with
    const strays = await db.getAllAsync<{ name: string }>(
      "SELECT name FROM exercises WHERE name LIKE 'Cope%Hagen%'",
    );
    for (const s of strays) await deleteExerciseCompletely(s.name);

    await mergeExercises('Klimzug', 'Pull-Up');
  });

  // Only main movers count as fatiguing, not muscles that merely assist.
  // The seeding above never overwrites an existing value, so corrections to
  // the defaults need their own pass.
  await runOnce(db, 'groups-main-movers-1', async () => {
    const corrections: Record<string, string> = {
      'Rückenstrecker': 'back',   // glutes only assist here
    };
    for (const [name, group] of Object.entries(corrections)) {
      await db.runAsync('UPDATE exercises SET muscle_group = ? WHERE name = ?', group, name);
    }
  });

  // The erectors work differently enough from lats and rhomboids to be their
  // own group: back extensions leave the lower back spent while a pulldown
  // right after is unaffected.
  await runOnce(db, 'groups-lower-back-1', async () => {
    const corrections: Record<string, string> = {
      'Rückenstrecker': 'lower_back',
      'Deadlift':        'lower_back,hamstrings,glutes',
    };
    for (const [name, group] of Object.entries(corrections)) {
      await db.runAsync('UPDATE exercises SET muscle_group = ? WHERE name = ?', group, name);
    }
  });

  // The front delt reaches roughly 90% of the chest's activation in the bench
  // press, well past the threshold, so shoulder work afterwards is affected.
  await runOnce(db, 'groups-bench-shoulders-1', async () => {
    await db.runAsync(
      "UPDATE exercises SET muscle_group = 'chest,shoulders,triceps' WHERE name = 'Bench Press'",
    );
  });

  await runOnce(db, 'rename-2026-08-2', async () => {
    const renames: Record<string, string> = {
      'Rudern':                 'Kabelrudern eng',
      'Bulgarische Kniebeuge':  'Bulgarian Split Squat',
      'Kniebeuge ohne Gewicht': 'Kniebeugemaschine',
      'Air Squat':              'Kniebeugemaschine',   // in case the earlier rename never ran
    };
    for (const [from, to] of Object.entries(renames)) {
      try { await renameExercise(from, to); } catch { /* name taken */ }
    }
    // A hydraulic machine is set in percent, not in kilos
    await db.runAsync(
      "UPDATE exercises SET tracking_type = 'percent' WHERE name = 'Kniebeugemaschine'",
    );
  });

  // The machine turned out to be a Keiser: pneumatic, and its display shows
  // resistance as a number in kg or lbs — the reading of 116 rules out a
  // percentage. Percent tracking would also discard that number, since it
  // records reps only, taking the exercise out of every strength statistic.
  await runOnce(db, 'keiser-squat-1', async () => {
    for (const from of ['Kniebeugemaschine', 'Kniebeuge ohne Gewicht', 'Air Squat', 'Squat Air']) {
      try { await renameExercise(from, 'Keiser Squat'); } catch { /* name taken */ }
    }
    await db.runAsync(
      "UPDATE exercises SET tracking_type = 'weight_reps' WHERE name = 'Keiser Squat'",
    );
  });

  // Exercises that already carried a value never received the refined
  // defaults, since seeding only fills empty fields. Where that value is
  // exactly what the old single-group expansion produced, it was never a
  // choice the user made — squats reading "quads + hamstrings + glutes" and
  // tricep pushdowns reading "biceps + triceps" both come from there.
  // The Keiser reports peak power for every set, so the field is there from
  // the start rather than waiting to be typed in during a workout
  await runOnce(db, 'keiser-peak-power-1', async () => {
    await db.runAsync(
      `UPDATE exercises SET extra_fields = ?
       WHERE name = 'Keiser Squat' AND extra_fields IS NULL`,
      JSON.stringify([{ id: 'f1_peakpower', label: 'Peak Power', unit: 'W' }]),
    );
  });

  // Percent used to occupy the reps column, which left no room for a rep
  // count at all. It now sits where the weight goes, so a percent exercise
  // records both numbers exactly like a weighted one.
  await runOnce(db, 'percent-reps-1', async () => {
    await db.runAsync(`
      UPDATE sets SET weight = reps, reps = ''
      WHERE weight = ''
        AND exercise_name IN (SELECT name FROM exercises WHERE tracking_type = 'percent')
    `);
  });

  await runOnce(db, 'groups-legacy-fix-1', async () => {
    const fromLegacy = new Set([
      'quads,hamstrings,glutes',   // was 'legs'
      'biceps,triceps',            // was 'arms'
      'chest', 'back', 'shoulders', 'core', 'cardio', 'other',
    ]);
    for (const [name, intended] of Object.entries(DEFAULT_MUSCLE_GROUPS)) {
      const row = await db.getFirstAsync<{ muscle_group: string | null }>(
        'SELECT muscle_group FROM exercises WHERE name = ?', name,
      );
      const current = row?.muscle_group ?? null;
      if (current && current !== intended && fromLegacy.has(current)) {
        await db.runAsync('UPDATE exercises SET muscle_group = ? WHERE name = ?', intended, name);
      }
    }
  });

  // Migration: add workout_id tracking to workouts (already exists)
  // Every exercise in DEFAULT_MUSCLE_GROUPS ships with the app, so a fresh
  // install starts with the full set already grouped rather than an empty list.
  //
  // Only on a genuinely empty database: re-inserting on every start would
  // resurrect anything the user deliberately deleted.
  const count = await db.getFirstAsync<{ c: number }>(
    'SELECT COUNT(*) as c FROM exercises'
  );
  if (count && count.c === 0) {
    for (const [name, group] of Object.entries(DEFAULT_MUSCLE_GROUPS)) {
      await db.runAsync(
        'INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group) VALUES (?, 0, ?)',
        name, group,
      );
    }
  }

  // Exercises added to the defaults after the app shipped never reach a
  // database that already has rows in it, since seeding above only runs on an
  // empty one. Insert them once by name, so a device that already deleted them
  // does not get them back on the next start.
  await runOnce(db, 'adductor-machines-1', async () => {
    for (const name of ['Adduktorenmaschine', 'Abduktorenmaschine']) {
      await db.runAsync(
        `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type)
         VALUES (?, 0, ?, 'weight_reps')`,
        name, DEFAULT_MUSCLE_GROUPS[name],
      );
      // If it was typed in by hand before it shipped, it is a default now
      await db.runAsync('UPDATE exercises SET is_custom = 0 WHERE name = ?', name);
    }
  });

  // The SZ bar carries a tag reading 12 kg, not the 15 kg every entry was
  // logged with, so the whole history of that exercise sits 3 kg too high.
  // Corrected in the sets themselves rather than at display time: e1RM,
  // trends, records and volume all read straight from here, and a correction
  // applied in one of them would leave the others disagreeing.
  await runOnce(db, 'sz-bar-12kg-1', async () => {
    const rows = await db.getAllAsync<{ id: number; weight: string }>(
      "SELECT id, weight FROM sets WHERE exercise_name = 'SZ-Curl'",
    );
    for (const row of rows) {
      const value = parseFloat(String(row.weight).replace(',', '.'));
      // Only a total that actually included the bar can lose the 3 kg
      if (!isFinite(value) || value <= 3) continue;
      const corrected = Math.round((value - 3) * 100) / 100;
      await db.runAsync('UPDATE sets SET weight = ? WHERE id = ?', String(corrected), row.id);
    }
  });

  // Shipping the two machines above created a second entry next to the
  // hand-typed spelling, so the same machine had two histories. Fold the
  // typed one into the default and keep every logged set.
  await runOnce(db, 'adductor-machines-merge-1', async () => {
    const spellings: Record<string, string> = {
      'Adduktoren-Maschine': 'Adduktorenmaschine',
      'Adduktoren Maschine': 'Adduktorenmaschine',
      'Abduktoren-Maschine': 'Abduktorenmaschine',
      'Abduktoren Maschine': 'Abduktorenmaschine',
    };
    for (const [from, into] of Object.entries(spellings)) {
      try { await mergeExercises(from, into); } catch { /* nothing to merge */ }
    }
  });

  // Entries that were typed in by hand before they shipped as defaults are
  // still flagged custom; line them up with what they now are
  await runOnce(db, 'standard-exercises-1', async () => {
    for (const name of Object.keys(DEFAULT_MUSCLE_GROUPS)) {
      await db.runAsync('UPDATE exercises SET is_custom = 0 WHERE name = ?', name);
    }
  });

  // A core routine the user asked to have set up rather than type in. Each
  // exercise carries its own prescription as a note, so the target is on the
  // card while the set is being logged, and the plan repeats them together.
  await runOnce(db, 'core-workout-1', async () => {
    const plan: {
      name: string; tracking: string; sides: boolean; groups: string; note: string;
    }[] = [
      { name: 'Copenhagen Plank', tracking: 'time', sides: true,
        groups: 'core,adductors', note: '3× 20–30 Sek. pro Seite' },
      { name: 'Side Plank', tracking: 'time', sides: true,
        groups: 'core', note: '3× 30–45 Sek. pro Seite' },
      { name: 'Dead Bug', tracking: 'bodyweight', sides: true,
        groups: 'core', note: '3× 10 pro Seite' },
      { name: 'Pallof Press', tracking: 'weight_reps', sides: true,
        groups: 'core', note: '3× 10 pro Seite' },
      { name: 'Med-Ball-Rotationswurf', tracking: 'weight_reps', sides: true,
        groups: 'core', note: '3× 6 pro Seite, explosiv' },
    ];

    for (const ex of plan) {
      await db.runAsync(
        `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type)
         VALUES (?, 0, ?, ?)`,
        ex.name, ex.groups, ex.tracking,
      );
      // Sides and the note are safe to set on an existing entry; the tracking
      // type is not, because it decides what already-logged numbers mean
      await db.runAsync(
        'UPDATE exercises SET has_sides = 1, notes = ?, is_custom = 0 WHERE name = ?',
        ex.note, ex.name,
      );
      const logged = await db.getFirstAsync<{ c: number }>(
        'SELECT COUNT(*) as c FROM sets WHERE exercise_name = ?', ex.name,
      );
      if ((logged?.c ?? 0) === 0) {
        await db.runAsync(
          'UPDATE exercises SET tracking_type = ? WHERE name = ?', ex.tracking, ex.name,
        );
      }
    }

    const exists = await db.getFirstAsync<{ id: number }>(
      'SELECT id FROM templates WHERE name = ?', 'Core',
    );
    if (!exists) {
      await createTemplate(
        'Core',
        plan.map(e => e.name),
        plan.map(e => `${e.name}: ${e.note}`).join('\n'),
      );
    }
  });

  // The user's two training days, set up rather than typed in. Most of the
  // exercises already existed, so the plans reuse those entries and keep the
  // history attached to them; only three were genuinely new.
  await runOnce(db, 'workouts-1-2-1', async () => {
    const newExercises: {
      name: string; tracking: string; sides: boolean; groups: string;
    }[] = [
      { name: 'Trizeps Overhead-Extension', tracking: 'weight_reps', sides: false, groups: 'triceps' },
      { name: 'Dips',                        tracking: 'bodyweight',  sides: false, groups: 'chest,triceps' },
      { name: 'Kurzhantel-Curl einarmig',    tracking: 'weight_reps', sides: true,  groups: 'biceps' },
    ];
    for (const ex of newExercises) {
      await db.runAsync(
        `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type, has_sides)
         VALUES (?, 0, ?, ?, ?)`,
        ex.name, ex.groups, ex.tracking, ex.sides ? 1 : 0,
      );
    }

    // [stored name, name to read in the note, prescription]. The built-ins are
    // keyed in English, which the German UI never shows, so the note spells
    // them the way the rest of the app does.
    type Entry = [string, string, string];
    const workout1: Entry[] = [
      ['Lat Pulldown',     'Latzug',            '3× 6–10 · oder Klimmzug'],
      ['Bench Press',      'Bankdrücken',       '3× 6–8'],
      ['Seitheben',        'Seitheben',         '3× 12–15'],
      ['Tricep Pushdown',  'Trizepsdrücken',    '3× 10–12 · im Wochenwechsel mit Overhead-Extension'],
      ['SZ-Curl',          'SZ-Curl',           '3× 8–12'],
      ['Copenhagen Plank', 'Copenhagen Plank',  '3× 20–30 Sek. pro Seite'],
      ['Pallof Press',     'Pallof Press',      '3× 10 pro Seite'],
    ];
    const workout2: Entry[] = [
      ['Med-Ball-Rotationswurf',   'Med-Ball-Rotationswurf',   '3× 6 pro Seite, explosiv, 1–3 kg'],
      ['Kabelrudern eng',          'Kabelrudern eng',          '3× 8–12'],
      ['Dips',                     'Dips',                     '3× 6–10'],
      ['Butterfly',                'Butterfly',                '3× 10–15'],
      ['Reverse Butterfly',        'Reverse Butterfly',        '3× 12–15'],
      ['Kurzhantel-Curl einarmig', 'Kurzhantel-Curl einarmig', '3× 10–12 pro Seite'],
      ['Side Plank',               'Side Plank',               '3× 30–45 Sek. pro Seite'],
      ['Dead Bug',                 'Dead Bug',                 '3× 10 pro Seite'],
      ['Copenhagen Plank',         'Copenhagen Plank',         'nur in der Vorbereitung · 3× 20–30 Sek. pro Seite'],
    ];

    // Only where the exercise has no note yet: one the user wrote themselves
    // outranks a prescription, and Copenhagen Plank is in both plans
    for (const [name, , note] of [...workout1, ...workout2]) {
      await db.runAsync(
        'UPDATE exercises SET notes = ? WHERE name = ? AND notes IS NULL', note, name,
      );
    }
    // The med ball got its note from the Core plan above, one load hint short.
    // Overwritten only if it still reads exactly as that migration left it.
    await db.runAsync(
      `UPDATE exercises SET notes = ?
       WHERE name = 'Med-Ball-Rotationswurf' AND notes = ?`,
      '3× 6 pro Seite, explosiv, 1–3 kg', '3× 6 pro Seite, explosiv',
    );

    for (const [title, entries] of [['Workout 1', workout1], ['Workout 2', workout2]] as const) {
      const exists = await db.getFirstAsync<{ id: number }>(
        'SELECT id FROM templates WHERE name = ?', title,
      );
      if (exists) continue;
      await createTemplate(
        title,
        entries.map(([name]) => name),
        entries.map(([, label, note], i) => `${i + 1}. ${label}: ${note}`).join('\n'),
      );
    }
  });

  // The one-arm dumbbell curl was created as its own exercise a migration
  // ago; it is the built-in Bicep Curl the user already logs. Folded back in
  // so the plan points at the entry that carries the history.
  await runOnce(db, 'dumbbell-curl-merge-1', async () => {
    try { await mergeExercises('Kurzhantel-Curl einarmig', 'Bicep Curl'); } catch { /* gone already */ }
    await db.runAsync(
      "UPDATE exercises SET has_sides = 1 WHERE name = 'Bicep Curl'",
    );
    await db.runAsync(
      "UPDATE exercises SET notes = ? WHERE name = 'Bicep Curl' AND notes IS NULL",
      '3× 10–12 pro Seite',
    );
    // The plan's note is free text and still names the exercise that is gone
    await db.runAsync(
      `UPDATE templates SET notes = REPLACE(notes, ?, ?) WHERE notes IS NOT NULL`,
      'Kurzhantel-Curl einarmig', 'Bizepscurl einarmig',
    );
  });

  // Two slots in Workout 1 are a choice rather than a fixed exercise. Pairing
  // them lets the workout card switch between the two, instead of the plan
  // carrying one of them and a note about the other.
  await runOnce(db, 'variant-pairs-1', async () => {
    await setExerciseAlternative('Lat Pulldown', 'Pull-Up');
    await setExerciseAlternative('Tricep Pushdown', 'Trizeps Overhead-Extension');

    // The notes told the user to remember the swap; the card does it now
    const notes: [string, string][] = [
      ['3× 6–10 · oder Klimmzug', '3× 6–10'],
      ['3× 10–12 · im Wochenwechsel mit Overhead-Extension', '3× 10–12 · im Wochenwechsel'],
    ];
    for (const [from, to] of notes) {
      await db.runAsync(
        'UPDATE exercises SET notes = ? WHERE notes = ?', to, from,
      );
      await db.runAsync(
        `UPDATE templates SET notes = REPLACE(notes, ?, ?) WHERE notes IS NOT NULL`,
        from, to,
      );
    }
  });

  // The dynamic version of the Copenhagen plank: same position, but the
  // bottom leg is raised and lowered, so it counts reps where the plank
  // counts seconds. Paired as its variant, which reaches all three plans the
  // plank appears in at once.
  await runOnce(db, 'copenhagen-adduction-1', async () => {
    await db.runAsync(
      `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type, has_sides)
       VALUES ('Copenhagen Adduction', 0, 'core,adductors', 'bodyweight', 1)`,
    );
    // Deliberately the same groups as the plank, so the two count as tiring
    // each other in the comparison rather than reading as unrelated work
    await setExerciseAlternative('Copenhagen Plank', 'Copenhagen Adduction');
  });

  // Two calisthenics sessions, spelled out by the user down to rest times and
  // progressions. Each line below is one exercise: how it is measured, which
  // muscles it tires, how long the rest is, the note that carries its sets,
  // superset letter and next progression step, and the no-equipment exercise
  // it can be switched to while travelling.
  await runOnce(db, 'calisthenics-workouts-1', async () => {
    type Line = {
      name: string; tracking: string; sides: number; groups: string;
      rest: number | null; note: string | null; travel: string | null;
    };

    const upper: Line[] = [
      { name: 'Scapula Pull-up', tracking: 'bodyweight', sides: 0, groups: 'back', rest: null, note: 'Warm-up · 2×10', travel: null },
      { name: 'Scapula Push-up', tracking: 'bodyweight', sides: 0, groups: 'chest', rest: null, note: 'Warm-up · 2×10', travel: null },
      { name: 'Dead Hang', tracking: 'time', sides: 0, groups: 'back', rest: null, note: 'Warm-up · 2×30 Sek.', travel: null },
      { name: 'Weighted Pull-up', tracking: 'weight_reps', sides: 0, groups: 'back,biceps', rest: 90, note: 'Supersatz A1 · 4×5–6 · +5–10 kg\nNächste Stufe: +2,5 kg bei 4×6', travel: 'Archer Pull-up' },
      { name: 'Dips', tracking: 'bodyweight', sides: 0, groups: 'chest,triceps', rest: 90, note: 'Supersatz A2 · Barren · 4×6–10 · Körpergewicht\nNächste Stufe: Ring Dips oder +Gewicht bei 4×10', travel: 'Stuhl-Dips' },
      { name: 'Ring Row', tracking: 'bodyweight', sides: 0, groups: 'back,biceps', rest: 90, note: 'Supersatz B1 · Füße erhöht · 3×8–12\nNächste Stufe: Tuck Front Lever Row', travel: 'Tisch-Row' },
      { name: 'Pseudo-Planche Push-up', tracking: 'bodyweight', sides: 0, groups: 'chest,shoulders,triceps', rest: 90, note: 'Supersatz B2 · 3×8–12\nNächste Stufe: Ring Push-up / Archer Push-up\nReise: gleich', travel: null },
      { name: 'Pike Push-up', tracking: 'bodyweight', sides: 0, groups: 'shoulders,triceps', rest: 90, note: 'C · Füße erhöht · 3×6–10\nNächste Stufe: Wand-Handstand-Push-up', travel: null },
      { name: 'Explosive Pull-up', tracking: 'bodyweight', sides: 0, groups: 'back,biceps', rest: 90, note: 'Muscle-up-Vorbereitung · 4×3–5 · Brust zur Stange\nNächste Stufe: Negative Muscle-ups 3×3', travel: null },
      { name: 'Straight Bar Dips', tracking: 'bodyweight', sides: 0, groups: 'chest,triceps', rest: 90, note: 'Muscle-up-Vorbereitung · 3×6–8\nNächste Stufe: Negative Muscle-ups 3×3', travel: null },
      { name: 'Beinheben hängend', tracking: 'bodyweight', sides: 0, groups: 'core', rest: 60, note: 'Core · 3×8–12', travel: 'Lying Leg Raises' },
      { name: 'Hollow Body Hold', tracking: 'time', sides: 0, groups: 'core', rest: 60, note: 'Core · 3×20–40 Sek.', travel: null },
      { name: 'Tuck L-Sit', tracking: 'time', sides: 0, groups: 'core', rest: 60, note: 'Core · 3×10–20 Sek.', travel: 'L-Sit auf zwei Stühlen' },
    ];
    const legs: Line[] = [
      { name: 'Glute Bridge', tracking: 'bodyweight', sides: 0, groups: 'glutes', rest: null, note: 'Warm-up · 2×15', travel: null },
      { name: 'Cossack Squat', tracking: 'bodyweight', sides: 1, groups: 'quads,glutes,adductors', rest: null, note: 'Warm-up · 2×6 pro Seite', travel: null },
      { name: 'Squat Jump', tracking: 'bodyweight', sides: 0, groups: 'quads,glutes', rest: null, note: 'Warm-up · 2×5 locker', travel: null },
      { name: 'Broad Jump', tracking: 'bodyweight', sides: 0, groups: 'quads,glutes', rest: 120, note: 'Power · 4×3 · maximale Weite, sauber landen\nNächste Stufe: Box Jump / Depth Jump', travel: null },
      { name: 'Pistol Squat', tracking: 'bodyweight', sides: 1, groups: 'quads,glutes', rest: 120, note: 'Supersatz A1 · 4×5–8 pro Bein\nEinstieg: auf Box/Bank\nNächste Stufe: frei, dann mit Gewicht\nReise: gleich', travel: null },
      { name: 'Nordic Curl', tracking: 'bodyweight', sides: 0, groups: 'hamstrings', rest: 120, note: 'Supersatz A2 · 4×4–6\nNächste Stufe: Hände später abfangen, dann voller Nordic', travel: 'Sliding Leg Curl' },
      { name: 'Bulgarian Split Squat', tracking: 'weight_reps', sides: 1, groups: 'quads,glutes', rest: 90, note: 'Supersatz B1 · volle Tiefe · 3×8–12 pro Bein · 3 Sek. runter\nNächste Stufe: +Rucksack/Kurzhanteln', travel: null },
      { name: 'Single-Leg Hip Thrust', tracking: 'bodyweight', sides: 1, groups: 'glutes', rest: 90, note: 'Supersatz B2 · 3×10–15 pro Bein\nNächste Stufe: 2 Sek. Pause oben', travel: null },
      { name: 'Shrimp Squat', tracking: 'bodyweight', sides: 1, groups: 'quads,glutes', rest: 90, note: 'Supersatz C1 · 3×5–8 pro Bein\nEinstieg: Hand am Rahmen\nNächste Stufe: hinteres Knie nicht absetzen', travel: null },
      { name: 'Copenhagen Plank', tracking: 'time', sides: 1, groups: 'core,adductors', rest: 90, note: null, travel: null },
      { name: 'Einbeiniges Wadenheben', tracking: 'bodyweight', sides: 1, groups: 'calves', rest: null, note: 'Finisher · an der Stufe · 3×12–15 pro Bein', travel: null },
      { name: 'Wall Sit', tracking: 'time', sides: 0, groups: 'quads', rest: null, note: 'Finisher · 1× maximal', travel: null },
    ];
    // The travel swaps need to exist as exercises before anything pairs to them
    const travel: { name: string; tracking: string; sides: number; groups: string }[] = [
      { name: 'Archer Pull-up', tracking: 'bodyweight', sides: 0, groups: 'back,biceps' },
      { name: 'Stuhl-Dips', tracking: 'bodyweight', sides: 0, groups: 'chest,triceps' },
      { name: 'Tisch-Row', tracking: 'bodyweight', sides: 0, groups: 'back,biceps' },
      { name: 'Lying Leg Raises', tracking: 'bodyweight', sides: 0, groups: 'core' },
      { name: 'L-Sit auf zwei Stühlen', tracking: 'time', sides: 0, groups: 'core' },
      { name: 'Sliding Leg Curl', tracking: 'bodyweight', sides: 0, groups: 'hamstrings' },
    ];

    for (const ex of [...travel, ...upper, ...legs]) {
      await db.runAsync(
        `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type, has_sides)
         VALUES (?, 0, ?, ?, ?)`,
        ex.name, ex.groups, ex.tracking, ex.sides,
      );
    }

    for (const ex of [...upper, ...legs]) {
      // Never overwrite what is already there: three of these exercises
      // predate this plan and carry the user's own settings and history
      if (ex.note !== null) {
        await db.runAsync(
          'UPDATE exercises SET notes = ? WHERE name = ? AND notes IS NULL', ex.note, ex.name,
        );
      }
      if (ex.rest !== null) {
        await db.runAsync(
          'UPDATE exercises SET rest_time = ? WHERE name = ? AND rest_time IS NULL',
          ex.rest, ex.name,
        );
      }
      // INSERT OR IGNORE leaves an existing exercise untouched, so a plan
      // counting per leg has to say so separately. Only ever switched on:
      // the plan knows the exercise is one-sided, never that it is not.
      if (ex.sides === 1) {
        await db.runAsync('UPDATE exercises SET has_sides = 1 WHERE name = ?', ex.name);
      }
      if (ex.travel) {
        const current = await db.getFirstAsync<{ alternative: string | null }>(
          'SELECT alternative FROM exercises WHERE name = ?', ex.name,
        );
        // A pairing already made — the Copenhagen plank's — outranks this one
        if (!current?.alternative) await setExerciseAlternative(ex.name, ex.travel);
      }
    }

    const plans: [string, Line[], string][] = [
      ['Calisthenics Oberkörper', upper,
       'Warm-up: Scapula Pull-up 2×10 · Scapula Push-up 2×10 · Dead Hang 2×30 Sek.\n'
       + 'Supersatz A (90 Sek. nach dem Paar): Weighted Pull-up 4×5–6 · Dips 4×6–10\n'
       + 'Supersatz B (90 Sek.): Ring Row 3×8–12 · Pseudo-Planche Push-up 3×8–12\n'
       + 'C (90 Sek.): Pike Push-up 3×6–10\n'
       + 'Muscle-up-Vorbereitung: Explosive Pull-up 4×3–5 · Straight Bar Dips 3×6–8\n'
       + 'Core (60 Sek.): Beinheben hängend 3×8–12 · Hollow Body Hold 3×20–40 Sek. · Tuck L-Sit 3×10–20 Sek.\n'
       + '\nSchafft man alle Sätze sauber am oberen Ende der Spanne, in der nächsten Einheit eine Stufe hoch.'],
      ['Calisthenics Beine', legs,
       'Warm-up: Glute Bridge 2×15 · Cossack Squat 2×6 pro Seite · Squat Jump 2×5 locker\n'
       + 'Power (2 Min.): Broad Jump 4×3 maximale Weite\n'
       + 'Supersatz A (2 Min. nach dem Paar): Pistol Squat 4×5–8 pro Bein · Nordic Curl 4×4–6\n'
       + 'Supersatz B (90 Sek.): Bulgarian Split Squat 3×8–12 pro Bein · Single-Leg Hip Thrust 3×10–15 pro Bein\n'
       + 'Supersatz C (60–90 Sek.): Shrimp Squat 3×5–8 pro Bein · Copenhagen Plank 3×20–30 Sek. pro Seite\n'
       + 'Finisher: Einbeiniges Wadenheben 3×12–15 pro Bein · Wall Sit 1× maximal\n'
       + '\nSchafft man alle Sätze sauber am oberen Ende der Spanne, in der nächsten Einheit eine Stufe hoch.'],
    ];

    for (const [title, lines, note] of plans) {
      const exists = await db.getFirstAsync<{ id: number }>(
        'SELECT id FROM templates WHERE name = ?', title,
      );
      if (!exists) await createTemplate(title, lines.map(l => l.name), note);
    }
  });

  // Three more entries for the leg session: the two hip machines, and a
  // deadlift whose one-legged version is its variant.
  await runOnce(db, 'legs-machines-deadlift-1', async () => {
    await db.runAsync(
      `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type, has_sides)
       VALUES ('Einbeiniges Kreuzheben', 0, 'hamstrings,glutes', 'weight_reps', 1)`,
    );
    const current = await db.getFirstAsync<{ alternative: string | null }>(
      "SELECT alternative FROM exercises WHERE name = 'Deadlift'",
    );
    if (!current?.alternative) {
      await setExerciseAlternative('Deadlift', 'Einbeiniges Kreuzheben');
    }

    const plan = await db.getFirstAsync<{ id: number }>(
      "SELECT id FROM templates WHERE name = 'Calisthenics Beine'",
    );
    if (!plan) return;

    const rows = await db.getAllAsync<{ exercise_name: string }>(
      'SELECT exercise_name FROM template_exercises WHERE template_id = ? ORDER BY sort_order ASC',
      plan.id,
    );
    const order = rows.map(r => r.exercise_name);

    /**
     * Places an exercise straight after the one it belongs with, rather than
     * at the end — the plan is read top to bottom while training. Falls back
     * to the end if the anchor is gone, so a reordered plan still works.
     */
    const insertAfter = (anchorName: string, ...names: string[]) => {
      const fresh = names.filter(n => !order.includes(n));
      if (fresh.length === 0) return;
      const at = order.indexOf(anchorName);
      order.splice(at === -1 ? order.length : at + 1, 0, ...fresh);
    };
    insertAfter('Broad Jump', 'Deadlift');
    insertAfter('Copenhagen Plank', 'Adduktorenmaschine', 'Abduktorenmaschine');

    if (order.length !== rows.length) {
      await db.runAsync('DELETE FROM template_exercises WHERE template_id = ?', plan.id);
      for (let i = 0; i < order.length; i++) {
        await db.runAsync(
          'INSERT INTO template_exercises (template_id, exercise_name, sort_order) VALUES (?, ?, ?)',
          plan.id, order[i], i,
        );
      }
    }

    // The plan's note is free text; a replace that finds nothing is a no-op,
    // which is what should happen once the user has rewritten it themselves
    for (const [from, to] of [
      ['Power (2 Min.): Broad Jump 4×3 maximale Weite',
       'Power (2 Min.): Broad Jump 4×3 maximale Weite\nKreuzheben: einbeinig oder zweibeinig — Umschalter auf der Karte'],
      ['Finisher: Einbeiniges Wadenheben',
       'Maschinen: Adduktorenmaschine · Abduktorenmaschine\nFinisher: Einbeiniges Wadenheben'],
    ]) {
      await db.runAsync(
        "UPDATE templates SET notes = REPLACE(notes, ?, ?) WHERE id = ? AND notes IS NOT NULL",
        from, to, plan.id,
      );
    }
  });

  // The one-legged deadlift added above already existed under the user's own
  // name, which no migration could have known — it was typed into the app,
  // not shipped with it. Theirs carries the logged sets, so the empty entry
  // folds into it rather than the other way round.
  await runOnce(db, 'single-leg-deadlift-merge-1', async () => {
    const own = 'Kreuzheben Einbeinig';
    const exists = await db.getFirstAsync<{ name: string }>(
      'SELECT name FROM exercises WHERE name = ?', own,
    );
    // On a device without it, the entry added above stays as it is
    if (!exists) return;

    try { await mergeExercises('Einbeiniges Kreuzheben', own); } catch { /* already gone */ }

    // Deadlift still points at the name that just disappeared
    await setExerciseAlternative('Deadlift', own);
    await db.runAsync('UPDATE exercises SET has_sides = 1 WHERE name = ?', own);
    await db.runAsync(
      `UPDATE exercises SET muscle_group = 'hamstrings,glutes'
       WHERE name = ? AND muscle_group IS NULL`,
      own,
    );
  });

  // Both deadlifts are trained in the same session — two sets of each — so
  // they are two entries in the plan, not one slot with a switch between
  // them. The pairing goes: offering to swap an exercise for one already on
  // the card is no choice at all.
  await runOnce(db, 'deadlift-both-1', async () => {
    // Whichever name this ended up under: the user's own on their device, the
    // shipped one on a fresh install
    const single = await db.getFirstAsync<{ name: string }>(
      `SELECT name FROM exercises WHERE name IN ('Kreuzheben Einbeinig', 'Einbeiniges Kreuzheben')
       ORDER BY name = 'Kreuzheben Einbeinig' DESC LIMIT 1`,
    );
    if (!single) return;

    await setExerciseAlternative('Deadlift', null);

    await db.runAsync(
      "UPDATE exercises SET notes = '2 Sätze' WHERE name = 'Deadlift' AND notes IS NULL",
    );
    await db.runAsync(
      "UPDATE exercises SET notes = '2 Sätze pro Bein' WHERE name = ? AND notes IS NULL",
      single.name,
    );

    const plan = await db.getFirstAsync<{ id: number }>(
      "SELECT id FROM templates WHERE name = 'Calisthenics Beine'",
    );
    if (!plan) return;

    const rows = await db.getAllAsync<{ exercise_name: string }>(
      'SELECT exercise_name FROM template_exercises WHERE template_id = ? ORDER BY sort_order ASC',
      plan.id,
    );
    const order = rows.map(r => r.exercise_name);
    if (!order.includes(single.name)) {
      const at = order.indexOf('Deadlift');
      order.splice(at === -1 ? order.length : at + 1, 0, single.name);
      await db.runAsync('DELETE FROM template_exercises WHERE template_id = ?', plan.id);
      for (let i = 0; i < order.length; i++) {
        await db.runAsync(
          'INSERT INTO template_exercises (template_id, exercise_name, sort_order) VALUES (?, ?, ?)',
          plan.id, order[i], i,
        );
      }
    }

    await db.runAsync(
      "UPDATE templates SET notes = REPLACE(notes, ?, ?) WHERE id = ? AND notes IS NOT NULL",
      'Kreuzheben: einbeinig oder zweibeinig — Umschalter auf der Karte',
      `Kreuzheben: 2 Sätze · ${single.name}: 2 Sätze pro Bein`,
      plan.id,
    );
  });

  // The machines and the two deadlifts were meant for the user's own leg
  // day, not the calisthenics programme they landed in. Moved across: taken
  // out of the plan they do not belong to, appended to the one they do.
  await runOnce(db, 'legs-additions-to-own-plan-1', async () => {
    const single = await db.getFirstAsync<{ name: string }>(
      `SELECT name FROM exercises WHERE name IN ('Kreuzheben Einbeinig', 'Einbeiniges Kreuzheben')
       ORDER BY name = 'Kreuzheben Einbeinig' DESC LIMIT 1`,
    );
    const moved = ['Deadlift', 'Adduktorenmaschine', 'Abduktorenmaschine']
      .concat(single ? [single.name] : []);

    const planId = async (name: string) =>
      (await db.getFirstAsync<{ id: number }>(
        'SELECT id FROM templates WHERE name = ?', name,
      ))?.id ?? null;

    /** Rewrites a plan's exercises from a list, numbering them from zero. */
    const writeOrder = async (id: number, order: string[]) => {
      await db.runAsync('DELETE FROM template_exercises WHERE template_id = ?', id);
      for (let i = 0; i < order.length; i++) {
        await db.runAsync(
          'INSERT INTO template_exercises (template_id, exercise_name, sort_order) VALUES (?, ?, ?)',
          id, order[i], i,
        );
      }
    };
    const exercisesOf = async (id: number) => (await db.getAllAsync<{ exercise_name: string }>(
      'SELECT exercise_name FROM template_exercises WHERE template_id = ? ORDER BY sort_order ASC', id,
    )).map(r => r.exercise_name);

    const calisthenics = await planId('Calisthenics Beine');
    if (calisthenics !== null) {
      const kept = (await exercisesOf(calisthenics)).filter(n => !moved.includes(n));
      await writeOrder(calisthenics, kept);
      // Undo the lines added to its note; a replace that finds nothing is a
      // no-op, which is right once the user has rewritten the note themselves
      for (const line of [
        `Kreuzheben: 2 Sätze · ${single?.name ?? ''}: 2 Sätze pro Bein\n`,
        'Kreuzheben: einbeinig oder zweibeinig — Umschalter auf der Karte\n',
        'Maschinen: Adduktorenmaschine · Abduktorenmaschine\n',
      ]) {
        await db.runAsync(
          'UPDATE templates SET notes = REPLACE(notes, ?, ?) WHERE id = ? AND notes IS NOT NULL',
          line, '', calisthenics,
        );
      }
    }

    // The user's own leg day. Appended rather than slotted in: its order is
    // theirs, and nothing here knows where they would want these.
    const own = await planId('Beine');
    if (own === null) return;
    const order = await exercisesOf(own);
    const missing = moved.filter(n => !order.includes(n));
    if (missing.length > 0) await writeOrder(own, [...order, ...missing]);
  });

  // Alternating split squats and walking lunges on the user's leg day: one
  // slot with a switch, the way the lat pulldown and pull-ups work, rather
  // than two entries of which one is always left empty.
  await runOnce(db, 'split-squat-lunge-1', async () => {
    const split = 'Bulgarian Split Squat';
    await db.runAsync(
      `INSERT OR IGNORE INTO exercises (name, is_custom, muscle_group, tracking_type, has_sides)
       VALUES ('Walking Lunge', 0, 'quads,glutes', 'weight_reps', 1)`,
    );

    const current = await db.getFirstAsync<{ alternative: string | null }>(
      'SELECT alternative FROM exercises WHERE name = ?', split,
    );
    if (!current?.alternative) await setExerciseAlternative(split, 'Walking Lunge');

    // The switch only shows on a card, so the slot has to be in the plan
    const plan = await db.getFirstAsync<{ id: number }>(
      "SELECT id FROM templates WHERE name = 'Beine'",
    );
    if (!plan) return;
    const listed = await db.getFirstAsync<{ n: number }>(
      'SELECT COUNT(*) as n FROM template_exercises WHERE template_id = ? AND exercise_name = ?',
      plan.id, split,
    );
    if ((listed?.n ?? 0) === 0) {
      const next = await db.getFirstAsync<{ m: number | null }>(
        'SELECT MAX(sort_order) as m FROM template_exercises WHERE template_id = ?', plan.id,
      );
      await db.runAsync(
        'INSERT INTO template_exercises (template_id, exercise_name, sort_order) VALUES (?, ?, ?)',
        plan.id, split, (next?.m ?? -1) + 1,
      );
    }
  });

  // The plan notes were written as one long line per block, which turns into
  // a wall of text as soon as it wraps on a phone. Rewritten with a heading
  // per block and one exercise per line, so a glance finds the next set.
  await runOnce(db, 'plan-notes-readable-1', async () => {
    const notes: [string, string][] = [
      ['Core',
       '• Copenhagen Plank — 3×20–30 Sek. pro Seite\n• Side Plank — 3×30–45 Sek. pro Seite\n• Dead Bug — 3×10 pro Seite\n• Pallof Press — 3×10 pro Seite\n• Med-Ball-Rotationswurf — 3×6 pro Seite, explosiv'],
      ['Workout 1',
       '• 1. Latzug — 3×6–10\n• 2. Bankdrücken — 3×6–8\n• 3. Seitheben — 3×12–15\n• 4. Trizepsdrücken — 3×10–12 · im Wochenwechsel\n• 5. SZ-Curl — 3×8–12\n\nCORE\n• 6. Copenhagen Plank — 3×20–30 Sek. pro Seite\n• 7. Pallof Press — 3×10 pro Seite'],
      ['Workout 2',
       '• 1. Med-Ball-Rotationswurf — 3×6 pro Seite, explosiv, 1–3 kg\n• 2. Kabelrudern eng — 3×8–12\n• 3. Dips — 3×6–10\n• 4. Butterfly — 3×10–15\n• 5. Reverse Butterfly — 3×12–15\n• 6. Bizepscurl einarmig — 3×10–12 pro Seite\n\nCORE\n• 7. Side Plank — 3×30–45 Sek. pro Seite\n• 8. Dead Bug — 3×10 pro Seite\n• 9. Copenhagen Plank — 3×20–30 Sek. pro Seite · nur in der Vorbereitung'],
      ['Calisthenics Oberkörper',
       'WARM-UP\n• Scapula Pull-up — 2×10\n• Scapula Push-up — 2×10\n• Dead Hang — 2×30 Sek.\n\nSUPERSATZ A — 90 Sek. nach dem Paar\n• Weighted Pull-up — 4×5–6\n• Dips — 4×6–10\n\nSUPERSATZ B — 90 Sek. nach dem Paar\n• Ring Row — 3×8–12\n• Pseudo-Planche Push-up — 3×8–12\n\nEINZELN — 90 Sek.\n• Pike Push-up — 3×6–10\n\nMUSCLE-UP-VORBEREITUNG — 90 Sek.\n• Explosive Pull-up — 4×3–5\n• Straight Bar Dips — 3×6–8\n\nCORE — 60 Sek.\n• Beinheben hängend — 3×8–12\n• Hollow Body Hold — 3×20–40 Sek.\n• Tuck L-Sit — 3×10–20 Sek.\n\nAlle Sätze sauber am oberen Ende der Spanne?\n→ nächste Einheit eine Stufe hoch.'],
      ['Calisthenics Beine',
       'WARM-UP\n• Glute Bridge — 2×15\n• Cossack Squat — 2×6 pro Seite\n• Squat Jump — 2×5 locker\n\nPOWER — 2 Min.\n• Broad Jump — 4×3 · maximale Weite\n\nSUPERSATZ A — 2 Min. nach dem Paar\n• Pistol Squat — 4×5–8 pro Bein\n• Nordic Curl — 4×4–6\n\nSUPERSATZ B — 90 Sek. nach dem Paar\n• Bulgarian Split Squat — 3×8–12 pro Bein\n• Single-Leg Hip Thrust — 3×10–15 pro Bein\n\nSUPERSATZ C — 90 Sek. nach dem Paar\n• Shrimp Squat — 3×5–8 pro Bein\n• Copenhagen Plank — 3×20–30 Sek. pro Seite\n\nFINISHER\n• Einbeiniges Wadenheben — 3×12–15 pro Bein\n• Wall Sit — 1× maximal\n\nAlle Sätze sauber am oberen Ende der Spanne?\n→ nächste Einheit eine Stufe hoch.'],
    ];
    for (const [name, text] of notes) {
      await db.runAsync('UPDATE templates SET notes = ? WHERE name = ?', text, name);
    }

    // The user's own leg day has no note of its own; fill in what they asked
    // for, but never over something they wrote themselves
    await db.runAsync(
      `UPDATE templates SET notes = ? WHERE name = 'Beine' AND notes IS NULL`,
      [
        '• Kreuzheben — 2 Sätze',
        '• Kreuzheben Einbeinig — 2 Sätze pro Bein',
        '• Bulgarian Split Squat — abwechselnd mit Walking Lunge',
        '• Adduktorenmaschine',
        '• Abduktorenmaschine',
      ].join('\n'),
    );
  });
}

// ── Exercises ──────────────────────────────────────────────────

export async function getAllExercises(): Promise<{ id: number; name: string; isCustom: boolean; trackingType: string; restTime: number | null; hasSides: boolean; muscleGroup: string | null; extraFields: ExtraField[]; notes: string; alternative: string | null }[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ id: number; name: string; is_custom: number; tracking_type: string; rest_time: number | null; has_sides: number; muscle_group: string | null; extra_fields: string | null; notes: string | null; alternative: string | null }>(
    'SELECT * FROM exercises ORDER BY is_custom ASC, name ASC'
  );
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    isCustom: r.is_custom === 1,
    trackingType: r.tracking_type ?? 'weight_reps',
    restTime: r.rest_time ?? null,
    hasSides: r.has_sides === 1,
    muscleGroup: r.muscle_group ?? null,
    extraFields: parseExtraFields(r.extra_fields),
    notes: r.notes ?? '',
    alternative: r.alternative ?? null,
  }));
}

/**
 * Pairs two exercises as variants of the same slot in a plan, in both
 * directions — the switch has to work from whichever one is on the card.
 * Passing null for `other` breaks the pair.
 */
export async function setExerciseAlternative(name: string, other: string | null): Promise<void> {
  const db = await getDb();
  const previous = await db.getFirstAsync<{ alternative: string | null }>(
    'SELECT alternative FROM exercises WHERE name = ?', name,
  );
  if (previous?.alternative) {
    await db.runAsync(
      'UPDATE exercises SET alternative = NULL WHERE name = ?', previous.alternative,
    );
  }
  await db.runAsync('UPDATE exercises SET alternative = ? WHERE name = ?', other, name);
  if (other) {
    await db.runAsync('UPDATE exercises SET alternative = ? WHERE name = ?', name, other);
  }
}

/**
 * The note shown with an exercise — seat height, pin position, a form cue.
 * Kept on the exercise rather than on a workout: the machine is set the same
 * way every time, so the note has to be there before the first set is logged.
 */
export async function updateExerciseNotes(name: string, notes: string): Promise<void> {
  const db = await getDb();
  const trimmed = notes.trim();
  await db.runAsync(
    'UPDATE exercises SET notes = ? WHERE name = ?', trimmed || null, name,
  );
}

export async function updateExerciseExtraFields(name: string, fields: ExtraField[]): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'UPDATE exercises SET extra_fields = ? WHERE name = ?',
    fields.length > 0 ? JSON.stringify(fields) : null, name,
  );
}

export async function updateExerciseMuscleGroup(name: string, group: string | null): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE exercises SET muscle_group = ? WHERE name = ?', group, name);
}

export async function updateExerciseHasSides(name: string, hasSides: boolean): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE exercises SET has_sides = ? WHERE name = ?', hasSides ? 1 : 0, name);
}

export async function updateExerciseRestTime(name: string, restTime: number | null): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE exercises SET rest_time = ? WHERE name = ?', restTime, name);
}

export async function updateExerciseTrackingType(name: string, trackingType: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE exercises SET tracking_type = ? WHERE name = ?', trackingType, name);
}

export async function addCustomExercise(name: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('INSERT INTO exercises (name, is_custom) VALUES (?, 1)', name.trim());
}

export async function deleteCustomExercise(name: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM exercises WHERE name = ? AND is_custom = 1', name);
}

/**
 * Folds one exercise into another: its sets and plan entries are relabelled,
 * then the now-empty entry is removed. Used to reunite duplicates that came
 * from typos, keeping all the history.
 */
export async function mergeExercises(from: string, into: string): Promise<void> {
  const db = await getDb();
  const target = await db.getFirstAsync<{ name: string }>(
    'SELECT name FROM exercises WHERE name = ?', into,
  );
  if (!target) return;   // nothing to merge into

  await db.runAsync('UPDATE sets SET exercise_name = ? WHERE exercise_name = ?', into, from);
  // A plan could now list the target twice
  await db.runAsync(
    `DELETE FROM template_exercises
     WHERE exercise_name = ?
       AND template_id IN (SELECT template_id FROM template_exercises WHERE exercise_name = ?)`,
    from, into,
  );
  await db.runAsync('UPDATE template_exercises SET exercise_name = ? WHERE exercise_name = ?', into, from);
  await db.runAsync('DELETE FROM exercises WHERE name = ?', from);
}

/** How much history an exercise carries — shown before offering to delete it. */
export async function getExerciseUsage(name: string): Promise<{ sets: number; workouts: number; templates: number }> {
  const db = await getDb();
  const logged = await db.getFirstAsync<{ sets: number; workouts: number }>(
    'SELECT COUNT(*) as sets, COUNT(DISTINCT workout_id) as workouts FROM sets WHERE exercise_name = ?',
    name,
  );
  const templates = await db.getFirstAsync<{ c: number }>(
    'SELECT COUNT(DISTINCT template_id) as c FROM template_exercises WHERE exercise_name = ?',
    name,
  );
  return {
    sets: logged?.sets ?? 0,
    workouts: logged?.workouts ?? 0,
    templates: templates?.c ?? 0,
  };
}

/**
 * Removes an exercise and everything referring to it — logged sets included.
 * Irreversible, so callers must confirm against getExerciseUsage() first.
 */
export async function deleteExerciseCompletely(name: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM sets WHERE exercise_name = ?', name);
  await db.runAsync('DELETE FROM template_exercises WHERE exercise_name = ?', name);
  await db.runAsync('DELETE FROM exercises WHERE name = ?', name);
  // Workouts left without a single set would show up as empty entries
  await db.runAsync('DELETE FROM workouts WHERE id NOT IN (SELECT DISTINCT workout_id FROM sets)');
}

export async function renameExercise(oldName: string, newName: string): Promise<void> {
  const db = await getDb();
  const trimmed = newName.trim();
  await db.runAsync('UPDATE exercises SET name = ? WHERE name = ?', trimmed, oldName);
  await db.runAsync('UPDATE sets SET exercise_name = ? WHERE exercise_name = ?', trimmed, oldName);
  await db.runAsync('UPDATE template_exercises SET exercise_name = ? WHERE exercise_name = ?', trimmed, oldName);
}

// ── Workouts / Sets ────────────────────────────────────────────

// Create workout record immediately on start → enables auto-save per exercise
export async function createWorkoutRecord(date: string): Promise<number> {
  const db = await getDb();
  const result = await db.runAsync('INSERT INTO workouts (date) VALUES (?)', date);
  return result.lastInsertRowId;
}

// Save (or overwrite) sets for one exercise in an existing workout
export async function saveExerciseSets(
  workoutId: number,
  exerciseName: string,
  sets: { reps: string; weight: string; side?: string; extras?: Record<string, string> }[],
  /** Position of this exercise within the workout, 0-based. */
  exerciseOrder?: number,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'DELETE FROM sets WHERE workout_id = ? AND exercise_name = ?',
    workoutId, exerciseName,
  );
  for (let i = 0; i < sets.length; i++) {
    const s = sets[i];
    await db.runAsync(
      `INSERT INTO sets (workout_id, exercise_name, set_number, reps, weight, side, exercise_order, extras)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      workoutId, exerciseName, i + 1, s.reps, s.weight, s.side ?? null, exerciseOrder ?? null,
      s.extras && Object.values(s.extras).some(v => v !== '') ? JSON.stringify(s.extras) : null,
    );
  }
}

/**
 * Rewrites the exercise order of a workout already on disk.
 *
 * Reordering mid-session would otherwise leave exercises that were saved
 * earlier stamped with their old position, and the comparison reads that
 * position to decide what a session is comparable to.
 */
export async function updateExerciseOrder(workoutId: number, names: string[]): Promise<void> {
  const db = await getDb();
  for (let i = 0; i < names.length; i++) {
    await db.runAsync(
      'UPDATE sets SET exercise_order = ? WHERE workout_id = ? AND exercise_name = ?',
      i, workoutId, names[i],
    );
  }
}

export async function saveWorkout(
  date: string,
  exercises: { name: string; sets: { reps: string; weight: string }[] }[]
): Promise<void> {
  const db = await getDb();
  const result = await db.runAsync('INSERT INTO workouts (date) VALUES (?)', date);
  const workoutId = result.lastInsertRowId;

  for (const ex of exercises) {
    for (let i = 0; i < ex.sets.length; i++) {
      const s = ex.sets[i];
      await db.runAsync(
        'INSERT INTO sets (workout_id, exercise_name, set_number, reps, weight) VALUES (?, ?, ?, ?, ?)',
        workoutId, ex.name, i + 1, s.reps, s.weight
      );
    }
  }
}

/**
 * Correct one logged set after the fact.
 *
 * Addressed by row id rather than by workout and set number: numbers shift as
 * soon as a set in front of it is deleted, and a correction must never land on
 * a different set than the one that was tapped.
 */
export async function updateSet(
  setId: number,
  values: { reps: string; weight: string; extras: Record<string, string> },
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'UPDATE sets SET reps = ?, weight = ?, extras = ? WHERE id = ?',
    values.reps, values.weight, JSON.stringify(values.extras), setId,
  );
}

/** Removes a single set. The numbering of the rest is left as it was. */
export async function deleteSet(setId: number): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM sets WHERE id = ?', setId);
}

export async function deleteWorkout(workoutId: number): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM workouts WHERE id = ?', workoutId);
}

// ── History ────────────────────────────────────────────────────

export type HistoryRow = {
  /** Row id of the set, so the history can edit or drop exactly this one. */
  setId: number;
  workoutId: number;
  date: string;
  exerciseName: string;
  setNumber: number;
  reps: string;
  weight: string;
  side: string | null;
  extras: Record<string, string>;
  /** Of the exercise, so a row can be formatted without a second lookup. */
  trackingType: string;
  extraFields: ExtraField[];
};

export async function getHistory(): Promise<HistoryRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    setId: number; workoutId: number; date: string; exerciseName: string; setNumber: number;
    reps: string; weight: string; side: string | null; extras: string | null;
    trackingType: string | null; extraFields: string | null;
  }>(`
    SELECT
      s.id as setId,
      w.id as workoutId,
      w.date,
      s.exercise_name as exerciseName,
      s.set_number as setNumber,
      s.reps,
      s.weight,
      s.side,
      s.extras,
      e.tracking_type as trackingType,
      e.extra_fields as extraFields
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    LEFT JOIN exercises e ON e.name = s.exercise_name
    ORDER BY w.date DESC, s.exercise_name ASC, s.set_number ASC
  `);
  return rows.map(r => ({
    ...r,
    // An exercise deleted after the fact leaves the join empty
    trackingType: r.trackingType ?? 'weight_reps',
    extras: parseExtras(r.extras),
    extraFields: parseExtraFields(r.extraFields),
  }));
}

export async function getLastSessionForExercise(
  name: string
): Promise<{ date: string; sets: { reps: string; weight: string; side?: string; extras?: Record<string, string> }[] } | null> {
  const db = await getDb();
  const latest = await db.getFirstAsync<{ workoutId: number; date: string }>(`
    SELECT w.id as workoutId, w.date
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    WHERE s.exercise_name = ?
    ORDER BY w.date DESC
    LIMIT 1
  `, name);

  if (!latest) return null;

  const rawSets = await db.getAllAsync<{ reps: string; weight: string; side: string | null; extras: string | null }>(
    'SELECT reps, weight, side, extras FROM sets WHERE workout_id = ? AND exercise_name = ? ORDER BY set_number ASC',
    latest.workoutId, name
  );

  return {
    date: latest.date,
    sets: rawSets.map(s => ({
      reps: s.reps,
      weight: s.weight,
      ...(s.side ? { side: s.side } : {}),
      extras: parseExtras(s.extras),
    })),
  };
}

// ── Last workout detail ────────────────────────────────────────

export type LastWorkoutExercise = {
  name: string;
  sets: { reps: string; weight: string }[];
};

export async function getLastWorkoutDetail(): Promise<{
  date: string;
  exercises: LastWorkoutExercise[];
} | null> {
  const db = await getDb();
  const latest = await db.getFirstAsync<{ id: number; date: string }>(
    'SELECT id, date FROM workouts ORDER BY date DESC LIMIT 1'
  );
  if (!latest) return null;

  const rows = await db.getAllAsync<{ exercise_name: string; reps: string; weight: string }>(
    `SELECT exercise_name, reps, weight FROM sets
     WHERE workout_id = ? ORDER BY exercise_name ASC, set_number ASC`,
    latest.id
  );

  const exMap: Record<string, LastWorkoutExercise> = {};
  for (const row of rows) {
    if (!exMap[row.exercise_name]) exMap[row.exercise_name] = { name: row.exercise_name, sets: [] };
    exMap[row.exercise_name].sets.push({ reps: row.reps, weight: row.weight });
  }

  return { date: latest.date, exercises: Object.values(exMap) };
}

// ── Progress per exercise ──────────────────────────────────────

export type ProgressPoint = {
  date: string;
  maxWeight: number;
  maxReps: number;
  totalVolume: number;
  best1RM: number;   // best estimated 1RM = weight × (1 + reps/30)
};

export async function getExerciseProgress(exerciseName: string): Promise<ProgressPoint[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    date: string;
    maxWeight: number;
    maxReps: number;
    totalVolume: number;
    best1RM: number;
  }>(`
    SELECT
      w.date,
      MAX(CAST(s.weight AS REAL)) as maxWeight,
      MAX(CAST(s.reps   AS REAL)) as maxReps,
      SUM(CAST(s.weight AS REAL) * CAST(s.reps AS REAL)) as totalVolume,
      MAX(CAST(s.weight AS REAL) * (1.0 + CAST(s.reps AS REAL) / 30.0)) as best1RM
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    WHERE s.exercise_name = ?
    GROUP BY w.id
    ORDER BY w.date ASC
  `, exerciseName);

  return rows.map(r => ({
    date: r.date,
    maxWeight: r.maxWeight ?? 0,
    maxReps: r.maxReps ?? 0,
    totalVolume: r.totalVolume ?? 0,
    best1RM: r.best1RM ?? 0,
  }));
}

// ── Raw sets per exercise (for e1RM analysis) ─────────────────

export type ExerciseSetRow = {
  workoutId: number;
  date: string;
  setNumber: number;
  reps: string;
  weight: string;
};

export async function getExerciseSets(exerciseName: string): Promise<ExerciseSetRow[]> {
  const db = await getDb();
  return db.getAllAsync<ExerciseSetRow>(`
    SELECT
      w.id   as workoutId,
      w.date as date,
      s.set_number as setNumber,
      s.reps,
      s.weight
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    WHERE s.exercise_name = ?
    ORDER BY w.date ASC, s.set_number ASC
  `, exerciseName);
}

// ── Workout composition (which exercises, in which order) ─────

export type CompositionExercise = { name: string; muscleGroup: string | null };
export type WorkoutComposition = {
  workoutId: number;
  date: string;
  exercises: CompositionExercise[];
  /** True when the order came from insertion order rather than a stored one. */
  orderInferred: boolean;
};

/**
 * Every workout containing `exerciseName`, with its exercises in the order
 * they were trained.
 *
 * Workouts logged before exercise_order existed fall back to insertion order,
 * which is right unless an exercise was edited after a later one was saved.
 */
export async function getWorkoutCompositions(exerciseName: string): Promise<WorkoutComposition[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    workoutId: number;
    date: string;
    name: string;
    muscleGroup: string | null;
    ord: number | null;
    firstId: number;
  }>(`
    SELECT
      w.id   as workoutId,
      w.date as date,
      s.exercise_name as name,
      e.muscle_group  as muscleGroup,
      MIN(s.exercise_order) as ord,
      MIN(s.id)             as firstId
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    LEFT JOIN exercises e ON e.name = s.exercise_name
    WHERE w.id IN (SELECT workout_id FROM sets WHERE exercise_name = ?)
    GROUP BY w.id, s.exercise_name
    ORDER BY w.date ASC, COALESCE(MIN(s.exercise_order), 999999) ASC, MIN(s.id) ASC
  `, exerciseName);

  const byWorkout = new Map<number, WorkoutComposition>();
  for (const r of rows) {
    let entry = byWorkout.get(r.workoutId);
    if (!entry) {
      entry = { workoutId: r.workoutId, date: r.date, exercises: [], orderInferred: false };
      byWorkout.set(r.workoutId, entry);
    }
    if (r.ord === null) entry.orderInferred = true;
    entry.exercises.push({ name: r.name, muscleGroup: r.muscleGroup });
  }
  return [...byWorkout.values()];
}

// ── Extra measurements over time ──────────────────────────────

export type ExtraValueRow = {
  workoutId: number;
  date: string;
  setNumber: number;
  extras: Record<string, string>;
};

/** Every recorded extra value for one exercise, oldest first. */
export async function getExerciseExtraValues(exerciseName: string): Promise<ExtraValueRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    workoutId: number; date: string; setNumber: number; extras: string | null;
  }>(`
    SELECT w.id as workoutId, w.date as date, s.set_number as setNumber, s.extras
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    WHERE s.exercise_name = ? AND s.extras IS NOT NULL
    ORDER BY w.date ASC, s.set_number ASC
  `, exerciseName);

  return rows.map(r => ({
    workoutId: r.workoutId,
    date: r.date,
    setNumber: r.setNumber,
    extras: parseExtras(r.extras),
  }));
}

// ── Position of an exercise within its workout ────────────────

export type ExercisePosition = {
  workoutId: number;
  exerciseName: string;
  /** 1-based position among the exercises of that workout. */
  position: number;
  /** How many exercises the workout had, so "3 of 5" can be shown. */
  total: number;
};

/**
 * Where each exercise sat in each workout. Sessions logged before the order
 * was recorded fall back to insertion order, the same rule the comparison
 * uses, so both views tell the same story.
 */
export async function getExercisePositions(): Promise<ExercisePosition[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ workoutId: number; name: string }>(`
    SELECT w.id as workoutId, s.exercise_name as name
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    GROUP BY w.id, s.exercise_name
    ORDER BY w.id ASC, COALESCE(MIN(s.exercise_order), 999999) ASC, MIN(s.id) ASC
  `);

  const byWorkout = new Map<number, string[]>();
  for (const r of rows) {
    if (!byWorkout.has(r.workoutId)) byWorkout.set(r.workoutId, []);
    byWorkout.get(r.workoutId)!.push(r.name);
  }

  const out: ExercisePosition[] = [];
  for (const [workoutId, names] of byWorkout) {
    names.forEach((exerciseName, i) => {
      out.push({ workoutId, exerciseName, position: i + 1, total: names.length });
    });
  }
  return out;
}

// ── Recent sessions (last N workouts with full set detail) ────

export type SessionSet = { reps: string; weight: string; side: string | null; extras: Record<string, string> };
export type SessionExercise = { name: string; trackingType: string; sets: SessionSet[]; extraFields: ExtraField[] };
export type SessionDetail = { workoutId: number; date: string; exercises: SessionExercise[] };

export async function getRecentWorkouts(limit = 2): Promise<SessionDetail[]> {
  const db = await getDb();
  const workouts = await db.getAllAsync<{ id: number; date: string }>(`
    SELECT w.id, w.date
    FROM workouts w
    WHERE EXISTS (SELECT 1 FROM sets s WHERE s.workout_id = w.id)
    ORDER BY w.date DESC, w.id DESC
    LIMIT ?
  `, limit);

  const sessions: SessionDetail[] = [];
  for (const w of workouts) {
    const rows = await db.getAllAsync<{
      exercise_name: string;
      tracking_type: string | null;
      extra_fields: string | null;
      reps: string;
      weight: string;
      side: string | null;
      extras: string | null;
    }>(`
      SELECT s.exercise_name, e.tracking_type, e.extra_fields, s.reps, s.weight, s.side, s.extras
      FROM sets s
      LEFT JOIN exercises e ON e.name = s.exercise_name
      WHERE s.workout_id = ?
      ORDER BY s.set_number ASC
    `, w.id);

    const order: string[] = [];
    const exMap: Record<string, SessionExercise> = {};
    for (const r of rows) {
      if (!exMap[r.exercise_name]) {
        exMap[r.exercise_name] = {
          name: r.exercise_name,
          trackingType: r.tracking_type ?? 'weight_reps',
          sets: [],
          extraFields: parseExtraFields(r.extra_fields),
        };
        order.push(r.exercise_name);
      }
      exMap[r.exercise_name].sets.push({
        reps: r.reps, weight: r.weight, side: r.side, extras: parseExtras(r.extras),
      });
    }

    sessions.push({ workoutId: w.id, date: w.date, exercises: order.map(n => exMap[n]) });
  }
  return sessions;
}

// ── Progress by weight (reps per weight per session) ──────────

export type ProgressByWeightRow = {
  date: string;
  weight: number;
  maxReps: number;
};

export async function getExerciseProgressByWeight(
  exerciseName: string,
  firstSetOnly = false,
): Promise<ProgressByWeightRow[]> {
  const db = await getDb();
  return db.getAllAsync<ProgressByWeightRow>(`
    SELECT
      w.date,
      ROUND(CAST(s.weight AS REAL), 1) as weight,
      MAX(CAST(s.reps AS REAL)) as maxReps
    FROM workouts w
    JOIN sets s ON s.workout_id = w.id
    WHERE s.exercise_name = ?
      AND CAST(s.weight AS REAL) > 0
      AND CAST(s.reps   AS REAL) > 0
      AND (? = 0 OR s.set_number = 1)
    GROUP BY w.id, ROUND(CAST(s.weight AS REAL), 1)
    ORDER BY w.date ASC, weight ASC
  `, exerciseName, firstSetOnly ? 1 : 0);
}

// ── Import / Export ────────────────────────────────────────────

export async function exportAllData(): Promise<string> {
  const db = await getDb();
  const workouts = await db.getAllAsync<{ id: number; date: string }>('SELECT * FROM workouts ORDER BY date ASC');
  const sets = await db.getAllAsync<{ workout_id: number; exercise_name: string; set_number: number; reps: string; weight: string }>(
    'SELECT * FROM sets ORDER BY workout_id ASC, set_number ASC'
  );
  const customExercises = await db.getAllAsync<{ name: string }>(
    'SELECT name FROM exercises WHERE is_custom = 1'
  );

  return JSON.stringify({
    version: 1,
    exportedAt: new Date().toISOString(),
    workouts,
    sets,
    customExercises: customExercises.map(e => e.name),
  }, null, 2);
}

export async function importData(json: string): Promise<void> {
  const parsed = JSON.parse(json);
  if (!parsed.workouts || !parsed.sets) throw new Error('Invalid format');

  const db = await getDb();

  for (const w of parsed.workouts) {
    await db.runAsync('INSERT OR IGNORE INTO workouts (id, date) VALUES (?, ?)', w.id, w.date);
  }
  for (const s of parsed.sets) {
    await db.runAsync(
      'INSERT OR IGNORE INTO sets (workout_id, exercise_name, set_number, reps, weight) VALUES (?, ?, ?, ?, ?)',
      s.workout_id, s.exercise_name, s.set_number, s.reps, s.weight
    );
  }
  if (parsed.customExercises) {
    for (const name of parsed.customExercises) {
      await db.runAsync('INSERT OR IGNORE INTO exercises (name, is_custom) VALUES (?, 1)', name);
    }
  }
}

// ── Templates ──────────────────────────────────────────────────

export type Template = {
  id: number;
  name: string;
  exercises: string[];
  /** Set and rep prescriptions for the plan as a whole. */
  notes: string;
};

export async function getTemplates(): Promise<Template[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ id: number; name: string; notes: string | null }>(
    'SELECT * FROM templates ORDER BY created_at ASC'
  );
  const templates: Template[] = [];
  for (const row of rows) {
    const exRows = await db.getAllAsync<{ exercise_name: string }>(
      'SELECT exercise_name FROM template_exercises WHERE template_id = ? ORDER BY sort_order ASC',
      row.id
    );
    templates.push({
      id: row.id,
      name: row.name,
      exercises: exRows.map(e => e.exercise_name),
      notes: row.notes ?? '',
    });
  }
  return templates;
}

export async function createTemplate(name: string, exercises: string[], notes = ''): Promise<void> {
  const db = await getDb();
  const result = await db.runAsync(
    'INSERT INTO templates (name, notes) VALUES (?, ?)', name.trim(), notes.trim() || null,
  );
  const templateId = result.lastInsertRowId;
  for (let i = 0; i < exercises.length; i++) {
    await db.runAsync(
      'INSERT INTO template_exercises (template_id, exercise_name, sort_order) VALUES (?, ?, ?)',
      templateId, exercises[i], i
    );
  }
}

export async function updateTemplate(id: number, name: string, exercises: string[], notes = ''): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'UPDATE templates SET name = ?, notes = ? WHERE id = ?',
    name.trim(), notes.trim() || null, id,
  );
  await db.runAsync('DELETE FROM template_exercises WHERE template_id = ?', id);
  for (let i = 0; i < exercises.length; i++) {
    await db.runAsync(
      'INSERT INTO template_exercises (template_id, exercise_name, sort_order) VALUES (?, ?, ?)',
      id, exercises[i], i
    );
  }
}

export async function deleteTemplate(id: number): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM templates WHERE id = ?', id);
}

// ── Last workout date ──────────────────────────────────────────

export async function getLastWorkoutDate(): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ date: string }>(
    'SELECT date FROM workouts ORDER BY date DESC LIMIT 1'
  );
  return row?.date ?? null;
}
