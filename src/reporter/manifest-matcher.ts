import type { ManifestEntryV1 } from '../manifest.js'
import type { ReporterFragmentV1, ReporterTestOutcome } from './types.js'

export type ManifestMatch =
  | { readonly kind: 'matched'; readonly entry: ManifestEntryV1 }
  | { readonly kind: 'missing' | 'ambiguous' }

export interface OutcomeMatch {
  readonly outcome: ReporterTestOutcome
  readonly match: ManifestMatch
}

// Each pass runs over every outcome before the next begins, so a looser pass
// can never take a capture that a stricter one would give another outcome.
const PASSES = ['exact', 'normalized', 'fallback'] as const
type Pass = (typeof PASSES)[number]

interface TestIdentity {
  readonly name: string
  readonly fullName?: string
}

interface EntryQueue {
  readonly entries: ManifestEntryV1[]
  next: number
}

/**
 * The exact names captures were recorded with, by normalized form. A reported
 * name means its own spelling whenever a capture used it, and another spelling
 * only when that is the one spelling normalizing the same way. Distinct
 * spellings are distinct tests: which of them is still unclaimed is never a
 * reason to pick one.
 */
class Spellings {
  private readonly byNormalized = new Map<string, Set<string>>()

  add(name: string): void {
    const key = normalizeIdentity(name)
    const names = this.byNormalized.get(key) ?? new Set()
    this.byNormalized.set(key, names.add(name))
  }

  of(name: string): readonly string[] {
    const names = this.byNormalized.get(normalizeIdentity(name))
    if (!names) {
      return []
    }
    return names.has(name) ? [name] : [...names]
  }
}

/** Unclaimed captures by each exact name they were recorded with. */
class AliasIndex {
  private readonly entries = new Map<string, Set<ManifestEntryV1>>()
  private readonly spellings = new Spellings()

  add(name: string, entry: ManifestEntryV1): void {
    const entries = this.entries.get(name) ?? new Set()
    this.entries.set(name, entries.add(entry))
    this.spellings.add(name)
  }

  claim(entry: ManifestEntryV1): void {
    for (const name of identityNames(entry)) {
      this.entries.get(name)?.delete(entry)
    }
  }

  find(name: string): ReadonlySet<ManifestEntryV1> | 'ambiguous' {
    const [spelling, ...others] = this.spellings.of(name)
    if (others.length > 0) {
      return 'ambiguous'
    }
    return (
      (spelling === undefined ? undefined : this.entries.get(spelling)) ??
      new Set()
    )
  }
}

interface EntryGroup {
  /** Captures by their exact full name, in recording order. */
  readonly fullNames: Map<string, EntryQueue>
  readonly fullNameSpellings: Spellings
  readonly aliases: AliasIndex
  readonly withoutFullerIdentity: AliasIndex
  readonly specs: ManifestEntryV1[]
}

export class ManifestMatcher {
  readonly matchedEntries: Set<string> = new Set()
  private readonly groups = new Map<string, EntryGroup>()
  /** Group keys by their form with the spec path's case ignored. */
  private readonly groupSpellings = new Map<string, string[]>()
  private readonly scenarios = new Map<string, ManifestEntryV1>()
  private readonly byId = new Map<string, ManifestEntryV1>()
  private readonly groupedSpecs = new Map<
    ReporterTestOutcome,
    ReadonlySet<string>
  >()

  constructor(
    entries: readonly ManifestEntryV1[],
    fragments: readonly ReporterFragmentV1[] = [],
  ) {
    this.indexGroupedSpecs(fragments)
    for (const entry of entries) {
      const group = this.getOrCreateGroup(entry)
      this.byId.set(entry.id, entry)
      if (entry.scope === 'spec') {
        group.specs.push(entry)
      } else if (entry.test) {
        indexTest(group, entry, entry.test)
      }
    }
  }

  private indexGroupedSpecs(fragments: readonly ReporterFragmentV1[]): void {
    // A retry can reuse a cid, so membership belongs to this fragment only.
    for (const fragment of fragments) {
      if (fragment.specs.length < 2) {
        continue
      }
      const paths = new Set(fragment.specs.map(foldSpecPath))
      for (const outcome of fragment.outcomes) {
        if (outcome.manifestEntryId || outcome.specEntryId) {
          this.groupedSpecs.set(outcome, paths)
        }
      }
    }
  }

  private getOrCreateGroup(entry: ManifestEntryV1): EntryGroup {
    const key = groupKey(entry)
    const existing = this.groups.get(key)
    if (existing) {
      return existing
    }
    const group: EntryGroup = {
      fullNames: new Map(),
      fullNameSpellings: new Spellings(),
      aliases: new AliasIndex(),
      withoutFullerIdentity: new AliasIndex(),
      specs: [],
    }
    this.groups.set(key, group)
    const caseless = caselessGroupKey(entry)
    const spellings = this.groupSpellings.get(caseless) ?? []
    spellings.push(key)
    this.groupSpellings.set(caseless, spellings)
    return group
  }

  /**
   * Full identities claim their captures before any short-title fallback runs,
   * so a fallback can never take a capture that another outcome identifies
   * exactly, whatever order the outcomes arrive in. Exact full names come
   * first; a name that differs only in case, spacing or Unicode form matches
   * only when no other capture's name normalizes the same way. An outcome
   * whose own spelling's captures are all claimed matches none of another
   * spelling's.
   */
  matchAll(outcomes: readonly ReporterTestOutcome[]): OutcomeMatch[] {
    // Reserve explicit test bindings before a legacy title can claim them.
    let matches: OutcomeMatch[] = outcomes.map((outcome) => {
      const id =
        outcome.manifestEntryId !== undefined
          ? outcome.manifestEntryId
          : outcome.specEntryId
      return {
        outcome,
        match: id ? this.matchBoundEntry(outcome, id) : { kind: 'missing' },
      }
    })
    for (const pass of PASSES) {
      matches = matches.map(({ outcome, match }) => ({
        outcome,
        // An ambiguous identity stays ambiguous rather than fall further.
        match: match.kind === 'missing' ? this.match(outcome, pass) : match,
      }))
    }
    return matches
  }

  private matchBoundEntry(
    outcome: ReporterTestOutcome,
    id: string,
  ): ManifestMatch {
    const entry = this.byId.get(id)
    if (
      entry?.runId !== outcome.runId ||
      entry.cid !== outcome.cid ||
      (outcome.manifestEntryId === undefined && entry.scope !== 'spec')
    ) {
      return { kind: 'missing' }
    }
    const recorded = specPath(entry.spec)
    const reported = specPath(outcome.spec)
    if (
      recorded !== reported &&
      recorded.toLowerCase() === reported.toLowerCase()
    ) {
      // A shared recording can span framework attempts. Check spelling at
      // its opening attempt, preserving distinct files on case-sensitive disks.
      const group = this.findGroup({ ...outcome, attempt: entry.attempt })
      if (group === 'ambiguous') {
        return { kind: 'ambiguous' }
      }
      if (group !== this.groups.get(groupKey(entry))) {
        return { kind: 'missing' }
      }
    } else if (recorded !== reported) {
      const paths =
        entry.scope === 'spec' ? this.groupedSpecs.get(outcome) : undefined
      if (
        !paths?.has(recorded.toLowerCase()) ||
        !paths.has(reported.toLowerCase())
      ) {
        return { kind: 'missing' }
      }
    }
    this.claim(this.getOrCreateGroup(entry), entry)
    return { kind: 'matched', entry }
  }

  private match(outcome: ReporterTestOutcome, pass: Pass): ManifestMatch {
    if (
      outcome.manifestEntryId !== undefined ||
      outcome.specEntryId !== undefined
    ) {
      return { kind: 'missing' }
    }
    const group = this.findGroup(outcome)
    if (group === 'ambiguous') {
      return { kind: 'ambiguous' }
    }
    if (!group) {
      return { kind: 'missing' }
    }
    const container = outcome.test.containerName
    // A scenario's parent id is stable across its steps and distinct for
    // same-titled scenarios and expanded outline rows.
    const scenarioKey = container
      ? JSON.stringify([
          groupKey(outcome),
          outcome.test.parent ?? '',
          container,
          outcome.scenarioRetry ?? 0,
        ])
      : undefined
    const assigned = scenarioKey ? this.scenarios.get(scenarioKey) : undefined
    if (assigned) {
      return { kind: 'matched', entry: assigned }
    }
    const identity = container
      ? { name: container, fullName: container }
      : outcome.test
    const result =
      pass === 'fallback'
        ? this.findFallback(group, identity)
        : this.findFullName(group, identity, pass)
    if (result.kind === 'matched') {
      if (incompatibleSkip(outcome, result.entry)) {
        return { kind: 'missing' }
      }
      this.claim(group, result.entry)
      if (scenarioKey) {
        this.scenarios.set(scenarioKey, result.entry)
      }
    }
    if (pass === 'fallback' && result.kind === 'missing') {
      return this.matchLegacySpec(group, outcome)
    }
    return result
  }

  private matchLegacySpec(
    group: EntryGroup,
    outcome: ReporterTestOutcome,
  ): ManifestMatch {
    const [spec, other] = group.specs
    if (!spec || incompatibleSkip(outcome, spec)) {
      return { kind: 'missing' }
    }
    if (other) {
      return { kind: 'ambiguous' }
    }
    this.matchedEntries.add(spec.id)
    return { kind: 'matched', entry: spec }
  }

  /**
   * Spec paths that differ only in case can be different files, so an
   * outcome's own spelling wins. Another spelling is used only when it is the
   * one recorded, and several are no basis for choosing.
   */
  private findGroup(
    outcome: GroupIdentity,
  ): EntryGroup | 'ambiguous' | undefined {
    const exact = this.groups.get(groupKey(outcome))
    if (exact) {
      return exact
    }
    const [spelling, ...others] =
      this.groupSpellings.get(caselessGroupKey(outcome)) ?? []
    if (others.length > 0) {
      return 'ambiguous'
    }
    return spelling === undefined ? undefined : this.groups.get(spelling)
  }

  private findFullName(
    group: EntryGroup,
    identity: TestIdentity,
    pass: Exclude<Pass, 'fallback'>,
  ): ManifestMatch {
    if (!identity.fullName) {
      return { kind: 'missing' }
    }
    let fullName = identity.fullName
    if (pass === 'normalized') {
      const [spelling, ...others] = group.fullNameSpellings.of(fullName)
      // The exact pass already tried the outcome's own full name.
      if (spelling === undefined || spelling === fullName) {
        return { kind: 'missing' }
      }
      if (others.length > 0) {
        return { kind: 'ambiguous' }
      }
      fullName = spelling
    }
    const queue = group.fullNames.get(fullName)
    while (queue && queue.next < queue.entries.length) {
      const entry = queue.entries[queue.next]
      if (entry && !this.matchedEntries.has(entry.id)) {
        return { kind: 'matched', entry }
      }
      queue.next++
    }
    return { kind: 'missing' }
  }

  private findFallback(
    group: EntryGroup,
    identity: TestIdentity,
  ): ManifestMatch {
    // When both sides have fuller identities, a shared short title is not
    // evidence that they describe the same test.
    const aliases = hasFullerIdentity(identity)
      ? group.withoutFullerIdentity
      : group.aliases
    let candidate: ManifestEntryV1 | undefined
    for (const name of [identity.name, identity.fullName]) {
      if (!name) {
        continue
      }
      const matches = aliases.find(name)
      if (matches === 'ambiguous' || matches.size > 1) {
        return { kind: 'ambiguous' }
      }
      if (matches.size === 0) {
        continue
      }
      const entry = matches.values().next().value
      if (candidate && candidate !== entry) {
        return { kind: 'ambiguous' }
      }
      candidate = entry
    }
    return candidate
      ? { kind: 'matched', entry: candidate }
      : { kind: 'missing' }
  }

  private claim(group: EntryGroup, entry: ManifestEntryV1): void {
    this.matchedEntries.add(entry.id)
    group.aliases.claim(entry)
    group.withoutFullerIdentity.claim(entry)
  }
}

// The execution result takes precedence over the capture decision. A test
// can pass or fail even when its video was filtered out or discarded.
const incompatibleSkip = (
  outcome: ReporterTestOutcome,
  entry: ManifestEntryV1,
): boolean => {
  if (outcome.status !== 'skipped' && outcome.status !== 'pending') {
    return false
  }
  // Parallel workers can report skipped captures without a test result.
  if (entry.result === 'unknown') {
    return entry.capture.decision !== 'skipped'
  }
  return entry.result !== 'skipped'
}

const indexTest = (
  group: EntryGroup,
  entry: ManifestEntryV1,
  test: TestIdentity,
): void => {
  if (test.fullName) {
    let queue = group.fullNames.get(test.fullName)
    if (!queue) {
      queue = { entries: [], next: 0 }
      group.fullNames.set(test.fullName, queue)
    }
    queue.entries.push(entry)
    group.fullNameSpellings.add(test.fullName)
  }
  // Cucumber scenarios use their title as both names. The longer title
  // reported for a step cannot confirm that scenario's identity.
  if (!hasFullerIdentity(test)) {
    group.withoutFullerIdentity.add(test.name, entry)
  }
  for (const name of identityNames(entry)) {
    group.aliases.add(name, entry)
  }
}

const hasFullerIdentity = (identity: TestIdentity): boolean => {
  return (
    !!identity.fullName &&
    normalizeIdentity(identity.fullName) !== normalizeIdentity(identity.name)
  )
}

const identityNames = (entry: ManifestEntryV1): string[] => {
  return [entry.test?.name, entry.test?.fullName].filter(
    (name): name is string => !!name,
  )
}

type GroupIdentity = Pick<ManifestEntryV1, 'runId' | 'cid' | 'spec' | 'attempt'>

const specPath = (spec: string): string => {
  return spec.replaceAll('\\', '/').replace(/^\.\//u, '')
}

const foldSpecPath = (spec: string): string => specPath(spec).toLowerCase()

const groupKey = (entry: GroupIdentity): string => {
  return JSON.stringify([
    entry.runId,
    entry.cid,
    specPath(entry.spec),
    entry.attempt,
  ])
}

const caselessGroupKey = (entry: GroupIdentity): string => {
  return JSON.stringify([
    entry.runId,
    entry.cid,
    foldSpecPath(entry.spec),
    entry.attempt,
  ])
}

const normalizeIdentity = (value: string): string => {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}
