import type { Db } from './db/client.js';
import { exportAnswers, exportMembers } from './db/store.js';
import { AGE_BANDS } from './settings.js';
import { RECIPE_LABELS } from './staff.js';
import { WELCOME_QUESTIONS } from './welcome.js';

const GENDER_WORDS = { man: 'male', woman: 'female', other: 'other' } as const;
// Answers are laid out with one column per question, in the order the forms ask them.
const QUESTION_COLUMNS = ['active', 'enjoying', 'connections', 'comfortable', 'lonely', 'closeness', 'disappointed', 'in_touch'];
const SURVEY_ORDER = ['baseline', 'weekly', 'exit'];

type Cell = string | number | null;

/** One value as a spreadsheet reads it: quoted when it needs to be, and never taken for a formula. */
function cell(value: Cell): string {
  if (value === null) return '';
  const text = typeof value === 'number' ? String(value) : /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  return [header, ...rows].map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

const day = (date: Date | null) => (date === null ? null : date.toISOString().slice(0, 10));

export interface PilotExport {
  /** One row for each time a member filled in a form: the sign-up question, each weekly check-in and the exit survey. */
  answers: string;
  /** One row for each member: who they are in the pilot, where they are now, and how much they have spoken. */
  members: string;
}

/**
 * Everything the pilot has recorded about its members, as two spreadsheets. Members appear
 * under their nicknames; nothing in either file names a Discord account. A pod's number can
 * be used again after it closes, so `pod_id`, which never repeats, is given beside it.
 */
export async function buildExport(db: Db, guildId: string): Promise<PilotExport> {
  const forms = new Map<string, { fixed: Cell[]; values: Map<string, number>; answeredAt: Date }>();
  for (const answer of await exportAnswers(db, guildId)) {
    const key = [answer.nickname, answer.survey, answer.period, answer.podId].join('|');
    const form = forms.get(key) ?? {
      fixed: [answer.nickname ?? '(erased)', answer.survey, answer.survey === 'weekly' ? answer.period : null, answer.podId, answer.podName],
      values: new Map<string, number>(),
      answeredAt: answer.answeredAt,
    };
    form.values.set(answer.question, answer.value);
    if (answer.answeredAt > form.answeredAt) form.answeredAt = answer.answeredAt;
    forms.set(key, form);
  }
  // Other questions may be added later; any not listed above still get a column, at the end.
  const extra = [...new Set([...forms.values()].flatMap((form) => [...form.values.keys()]))].filter(
    (question) => !QUESTION_COLUMNS.includes(question),
  );
  const questions = [...QUESTION_COLUMNS, ...extra.sort()];
  const ordered = [...forms.values()].sort(
    (a, b) =>
      String(a.fixed[0]).localeCompare(String(b.fixed[0])) ||
      SURVEY_ORDER.indexOf(String(a.fixed[1])) - SURVEY_ORDER.indexOf(String(b.fixed[1])) ||
      Number(a.fixed[2] ?? 0) - Number(b.fixed[2] ?? 0) ||
      Number(a.fixed[3] ?? 0) - Number(b.fixed[3] ?? 0),
  );
  const answers = toCsv(
    ['nickname', 'form', 'week', 'pod_id', 'pod_number', ...questions, 'answered_on'],
    ordered.map((form) => [...form.fixed, ...questions.map((question) => form.values.get(question) ?? null), day(form.answeredAt)]),
  );

  const members = toCsv(
    [
      'nickname', 'gender', 'age_range', 'interests', 'signed_up_on', 'status', 'pod_id', 'pod_number', 'pod_kind', 'pod_ages',
      'voice_notes', 'audio_seconds', 'last_note_on', ...WELCOME_QUESTIONS.map((question) => question.key),
    ],
    (await exportMembers(db, guildId)).map((member) => [
      member.nickname,
      member.gender ? GENDER_WORDS[member.gender] : null,
      member.ageBand === null ? null : (AGE_BANDS[member.ageBand] ?? null),
      member.interests.join('; '),
      day(member.signedUpAt),
      member.status,
      member.podId,
      member.podName,
      member.genderRecipe ? RECIPE_LABELS[member.genderRecipe] : null,
      member.ageRecipe,
      member.notes,
      Math.round(member.audioSeconds),
      day(member.lastNoteAt),
      ...WELCOME_QUESTIONS.map((question) => member.welcome[question.key] ?? null),
    ]),
  );
  return { answers, members };
}
