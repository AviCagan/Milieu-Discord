import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bondKey, matchPods, mixedCountsOk, pickReplacement, type Candidate, type PlannedPod } from '../src/matching.js';
import type { Gender } from '../src/settings.js';

const INTERESTS = ['Music', 'Books', 'Gaming', 'Sports', 'Travel', 'Pets', 'Tech', 'Outdoors'];

/** A repeatable crowd: `spec` lists how many of each gender, in sign-up order by round-robin. */
function crowd(spec: Partial<Record<Gender, number>>): Candidate[] {
  const left = { man: spec.man ?? 0, woman: spec.woman ?? 0, other: spec.other ?? 0 };
  const people: Candidate[] = [];
  let id = 1;
  while (left.man + left.woman + left.other > 0) {
    for (const gender of ['man', 'woman', 'other'] as const) {
      if (left[gender] === 0) continue;
      left[gender] -= 1;
      people.push({
        id,
        gender,
        ageBand: (id * 7) % 6,
        interests: [0, 1, 2].map((k) => INTERESTS[(id * 3 + k * 5) % INTERESTS.length] as string),
      });
      id += 1;
    }
  }
  return people;
}

const tally = (pod: PlannedPod) => ({
  men: pod.members.filter((m) => m.gender === 'man').length,
  women: pod.members.filter((m) => m.gender === 'woman').length,
  other: pod.members.filter((m) => m.gender === 'other').length,
});

function assertValid(pods: PlannedPod[], size: number): void {
  const seen = new Set<number>();
  for (const pod of pods) {
    assert.equal(pod.members.length, size);
    for (const member of pod.members) {
      assert.ok(!seen.has(member.id), 'nobody sits in two pods');
      seen.add(member.id);
    }
    const { men, women, other } = tally(pod);
    if (pod.genderRecipe === 'mixed') {
      assert.ok(mixedCountsOk(men, women, other), `mixed pod is balanced: ${men}/${women}/${other}`);
    } else {
      const expected = { men: men, women: women, other: other }[pod.genderRecipe];
      assert.equal(expected, size, `a ${pod.genderRecipe} pod holds only that gender`);
    }
  }
}

test('the balance rule for mixed pods', () => {
  assert.equal(mixedCountsOk(3, 3, 0), true);
  assert.equal(mixedCountsOk(4, 2, 0), true);
  assert.equal(mixedCountsOk(3, 2, 1), true);
  assert.equal(mixedCountsOk(5, 1, 0), false, 'one woman alone among men');
  assert.equal(mixedCountsOk(1, 5, 0), false, 'one man alone among women');
  assert.equal(mixedCountsOk(5, 0, 1), true, 'a lone "other" member is allowed');
  assert.equal(mixedCountsOk(6, 0, 0), false, 'one gender is not a mixed pod');
  assert.equal(mixedCountsOk(4, 1, 1), false);
});

test('thirty sign-ups make five valid pods of six with nobody left over', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const { pods, waiting } = matchPods(crowd({ man: 13, woman: 14, other: 3 }), 6, seed);
    assert.equal(pods.length, 5);
    assert.equal(waiting.length, 0);
    assertValid(pods, 6);
  }
});

test('too few "other" members to fill a pod all land in mixed pods', () => {
  for (const seed of [11, 12, 13, 14]) {
    const { pods } = matchPods(crowd({ man: 13, woman: 14, other: 3 }), 6, seed);
    for (const pod of pods) {
      if (tally(pod).other > 0) assert.equal(pod.genderRecipe, 'mixed');
    }
  }
});

test('single-gender and mixed pods are split about evenly when the crowd allows', () => {
  const { pods } = matchPods(crowd({ man: 30, woman: 30 }), 6, 42);
  assert.equal(pods.length, 10);
  assert.equal(pods.filter((pod) => pod.genderRecipe === 'mixed').length, 5);
  assertValid(pods, 6);
});

test('half the pods of each kind aim for a narrow age range', () => {
  const { pods } = matchPods(crowd({ man: 36, woman: 36 }), 6, 7);
  const single = pods.filter((pod) => pod.genderRecipe !== 'mixed');
  const mixed = pods.filter((pod) => pod.genderRecipe === 'mixed');
  assert.equal(single.filter((pod) => pod.ageRecipe === 'narrow').length, 3);
  assert.equal(mixed.filter((pod) => pod.ageRecipe === 'narrow').length, 3);
});

test('narrow pods end up with a tighter age range than the others', () => {
  const spread = (pod: PlannedPod) => {
    const bands = pod.members.map((member) => member.ageBand);
    return Math.max(...bands) - Math.min(...bands);
  };
  const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const narrow: number[] = [];
  const any: number[] = [];
  for (const seed of [1, 2, 3, 4, 5]) {
    for (const pod of matchPods(crowd({ man: 36, woman: 36 }), 6, seed).pods) {
      (pod.ageRecipe === 'narrow' ? narrow : any).push(spread(pod));
    }
  }
  assert.ok(average(narrow) < average(any), `narrow ${average(narrow)} vs any ${average(any)}`);
});

test('the latest sign-ups wait when the crowd does not divide evenly', () => {
  const people = crowd({ man: 16, woman: 16 });
  const { pods, waiting } = matchPods(people, 6, 3);
  assert.equal(pods.length, 5);
  assert.deepEqual(
    waiting.map((member) => member.id),
    people.slice(30).map((member) => member.id),
  );
});

test('a woman is never left alone among men, even if that means fewer pods', () => {
  for (const seed of [1, 2, 3]) {
    const { pods, waiting } = matchPods(crowd({ man: 11, woman: 1 }), 6, seed);
    assert.equal(pods.length, 1);
    assert.equal(pods[0]?.genderRecipe, 'men');
    assert.ok(waiting.some((member) => member.gender === 'woman'));
    assertValid(pods, 6);
  }
});

test('a later sign-up takes the seat when an earlier one cannot be placed', () => {
  // The first twelve are eleven men and one woman; the thirteenth, a man, lets two pods form.
  const people = [...crowd({ man: 11, woman: 1 }), { id: 99, gender: 'man' as const, ageBand: 2, interests: ['Music'] }];
  const { pods, waiting } = matchPods(people, 6, 5);
  assert.equal(pods.length, 2);
  assert.deepEqual(waiting.map((member) => member.gender), ['woman']);
  assertValid(pods, 6);
});

test('a full pod of "other" members can form, and one gender alone still gets pods', () => {
  const others = matchPods(crowd({ other: 6 }), 6, 1);
  assert.equal(others.pods[0]?.genderRecipe, 'other');
  const women = matchPods(crowd({ woman: 12 }), 6, 1);
  assert.deepEqual(women.pods.map((pod) => pod.genderRecipe), ['women', 'women']);
});

test('fewer people than one pod means everyone waits', () => {
  const { pods, waiting } = matchPods(crowd({ man: 2, woman: 3 }), 6, 1);
  assert.equal(pods.length, 0);
  assert.equal(waiting.length, 5);
});

test('the same sign-ups and seed always give the same pods, and another seed differs', () => {
  const people = crowd({ man: 15, woman: 15, other: 6 });
  const ids = (seed: number) => matchPods(people, 6, seed).pods.map((pod) => pod.members.map((m) => m.id).sort());
  assert.deepEqual(ids(9), ids(9));
  assert.notDeepEqual(ids(9), ids(10));
});

test('pod size is a setting', () => {
  const { pods } = matchPods(crowd({ man: 12, woman: 12 }), 4, 2);
  assert.equal(pods.length, 6);
  assertValid(pods, 4);
});

test('two people who picked each other are put in the same pod, whatever the seed', () => {
  const people = crowd({ woman: 18 });
  const together = (bonds: Set<string>, seed: number) => {
    const { pods } = matchPods(people, 6, seed, bonds);
    assertValid(pods, 6);
    return pods.some((pod) => [2, 17].every((id) => pod.members.some((member) => member.id === id)));
  };
  const seeds = Array.from({ length: 12 }, (_, index) => index + 1);
  const bonds = new Set([bondKey(17, 2)]);
  assert.ok(seeds.every((seed) => together(bonds, seed)));
  assert.ok(seeds.some((seed) => !together(new Set(), seed)), 'without the pick they are sometimes apart');
});

test('a pick never overrides the rules for who may share a pod', () => {
  // A man and a woman who picked each other cannot both be in a single-gender pod.
  const { pods } = matchPods(crowd({ man: 6, woman: 6 }), 6, 3, new Set([bondKey(1, 2)]));
  assertValid(pods, 6);
  for (const pod of pods.filter((candidate) => candidate.genderRecipe !== 'mixed')) {
    assert.ok(![1, 2].every((id) => pod.members.some((member) => member.id === id)));
  }
});

test('a free seat goes first to someone who picked, and was picked by, a member of the pod', () => {
  const person = (id: number, interests: string[]): Candidate => ({ id, gender: 'woman', ageBand: 2, interests });
  const pod = { genderRecipe: 'women' as const, ageRecipe: 'any' as const, members: [person(1, ['Music', 'Books']), person(2, ['Music'])] };
  const waiting = [person(10, ['Music', 'Books']), person(11, [])];
  assert.equal(pickReplacement(pod, waiting, new Set())?.id, 10, 'without a pick, the best fit');
  assert.equal(pickReplacement(pod, waiting, new Set(), new Set([bondKey(11, 2)]))?.id, 11);
  assert.equal(pickReplacement(pod, waiting, new Set([11]), new Set([bondKey(11, 2)]))?.id, 10, 'a block still comes first');
});

test('two people with a block between them are never put in the same new pod', () => {
  const blocks = new Set([bondKey(1, 2)]);
  const apart = (pods: PlannedPod[]) => pods.every((pod) => ![1, 2].every((id) => pod.members.some((member) => member.id === id)));
  // Six people cannot make a pod if two of them must be kept apart; a seventh lets one form.
  assert.equal(matchPods(crowd({ woman: 6 }), 6, 1, new Set(), blocks).pods.length, 0);
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const seven = matchPods(crowd({ woman: 7 }), 6, seed, new Set(), blocks);
    assert.equal(seven.pods.length, 1);
    assert.ok(apart(seven.pods));
    const twelve = matchPods(crowd({ woman: 12 }), 6, seed, new Set(), blocks);
    assert.equal(twelve.pods.length, 2);
    assert.ok(apart(twelve.pods));
    assertValid(twelve.pods, 6);
  }
});

test('a mixed pod that has lost all its women can take two back, but not one alone', () => {
  const person = (id: number, gender: 'man' | 'woman'): Candidate => ({ id, gender, ageBand: 2, interests: [] });
  const pod = { genderRecipe: 'mixed' as const, ageRecipe: 'any' as const, members: [person(1, 'man'), person(2, 'man'), person(3, 'man')] };
  const twoWomen = [person(10, 'woman'), person(11, 'woman')];
  // With two more seats to come, the first woman may join because the second can balance the pod.
  assert.equal(pickReplacement(pod, twoWomen, new Set(), new Set(), 2)?.id, 10);
  assert.equal(pickReplacement(pod, twoWomen, new Set(), new Set(), 0), null, 'not into the last seat');
  assert.equal(pickReplacement(pod, [person(10, 'woman')], new Set(), new Set(), 2), null, 'not if nobody can follow her');
  assert.equal(pickReplacement(pod, [person(10, 'woman'), person(12, 'man')], new Set(), new Set(), 2), null);
});
