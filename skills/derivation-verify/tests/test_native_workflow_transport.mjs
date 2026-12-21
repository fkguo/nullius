// Execute the checked-in script with the host protocol injected. This tests transport behavior,
// not an installed Workflow platform or a semantic model reviewer.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const source = readFileSync(new URL('../workflows/derivation_verify.js', import.meta.url), 'utf8')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const executeHost = new AsyncFunction('args', 'agent', 'parallel', 'phase', 'log', source.replace('export const meta =', 'const meta ='))
// This injected test callback returns objects only and never exposes tools.
const execute = (args, agent, ...rest) => executeHost(args, Object.assign(agent, { blind: agent }), ...rest)
const axes = ['input','execution','construction','applicability','diagnostic']
async function check(kind, requireRisk = false) {
  let calls = []
  const plain = 'Raw operands are 17 and 25. Independently expand 25=20+5, add 17+20=37 then add 5=42. Exact integers have no rounding error; a one-unit mismatch is detectable.\n' + 'Original intermediate step.\n'.repeat(200) + 'FULL_FINAL_ANCHOR'
  // CRLF lanes are quoted with plain newlines: only line endings may differ from the original.
  const complete = kind.startsWith('crlf-') ? plain.replace(/\n/g, '\r\n') : plain
  const claim = { id: 'anonymous', statement: 'Compute the sum of raw integers 17 and 25.', report_format: 'integer', method0: 'name one', method1: 'different name', requires_method_diversity: requireRisk, method_diversity_risk: 'Transcription' }
  const agent = async (prompt, options) => {
    calls.push({ prompt, options })
    if (options.label.startsWith('verify:')) {
      assert(options.schema.required.includes('derivation'))
      if (kind === 'failed' && options.label.endsWith('#1')) return null
      const d = { canonical_answer: '42', derivation: complete, derivation_summary: 'short navigation summary', confidence: 'high' }
      if (kind === 'missing') delete d.derivation
      // Author-supplied provenance must never overwrite runtime-owned observation.
      d.transport = { exit_code: 0, request: {prompt: 'author claims fresh'}, raw_output: 'author claims fresh' }
      return d
    }
    const packet = JSON.parse(prompt.split('FULL_DERIVATION_RECORDS_JSON:\n')[1].split('\n\n')[0])
    if (kind !== 'missing') assert(packet.every(d => d.derivation === complete && d.derivation.includes('FULL_FINAL_ANCHOR')))
    assert(packet.every(d => d.transport.request.prompt.includes(claim.statement)))
    assert(packet.every(d => JSON.parse(d.transport.raw_output).canonical_answer === '42'))
    if (kind === 'judge-outage') return null
    if (kind === 'no-majority') return { majority_answer: '', majority_size: 0, majority_indices: [], adjudicated_matches_majority: false }
    const assessment = packet.map((d, index) => ({ index, observed_method: 'exact addition from raw operands',
      input_independent: kind !== 'polluted', execution_independent: true, construction_independent: true,
      method_applicable: true, diagnostic: true, unresolved_defects: [],
      evidence: Object.fromEntries(axes.map(k => [k, { source_span: d.derivation?.slice(0, 200) || 'author claims fresh', reason: 'The mock source examiner inspects the complete raw operands and actual lane steps for ' + k }])) }))
    if (kind === 'risk-accepted') assessment.forEach(a => { a.evidence.diagnostic.reason = '整数相加无舍入误差。' })
    if (kind === 'blank-reason') assessment[0].evidence.diagnostic.reason = '  '
    if (kind.startsWith('crlf-')) assessment.forEach(a => axes.forEach(k => {
      const quote = plain.slice(0, 200)
      assert(quote.includes('\n') && !complete.includes(quote))
      a.evidence[k].source_span = kind === 'crlf-altered' ? quote.replace('5=42', '5=43')
        : kind === 'crlf-spacing' ? quote.replace('Raw operands are', 'Raw  operands are') : quote
    }))
    if (kind.startsWith('metadata-')) {
      const axis = kind.slice('metadata-'.length)
      assessment.forEach(a => { a.evidence[axis].source_span = claim.statement })
    }
    if (kind === 'transport-anchors-allowed') assessment.forEach(a => {
      a.evidence.input.source_span = claim.statement; a.evidence.execution.source_span = claim.statement
    })
    const risk = requireRisk ? [{indices: [0,1], addresses_shared_failure: true, methods_distinct: ['risk-accepted','crlf-accepted','risk-conflict','risk-duplicate','risk-other'].includes(kind),
      risk: kind === 'risk-other' ? 'Another distinct well specified risk.' : 'Transcription',
      method_analysis: '分别核对原始操作数。',
      evidence: packet.map((d,index) => ({index,source_span: kind.startsWith('crlf-') ? plain : d.derivation,reason:'原文列明两数。'}))}] : []
    if (['risk-conflict','risk-duplicate'].includes(kind)) risk.push({...risk[0], indices: [1,0], addresses_shared_failure: kind === 'risk-duplicate'})
    return { majority_answer: '42', majority_size: packet.length, majority_indices: packet.map((_,i)=>i),
      all_equivalent: true, adjudicated_matches_majority: true, adjudication_reason: 'Direct integer addition.', correct_answer_adjudicated: '42', outliers: 'none',
      independence_assessments: assessment, method_risk_assessments: risk }
  }
  const result = await execute({context:'Neutral raw inputs only.',max_iter:0,claims:[claim]},agent,fs=>Promise.all(fs.map(f=>f())),()=>{},()=>{})
  assert.equal(result.matrix[0].converged, ['accepted','risk-accepted','transport-anchors-allowed','crlf-accepted'].includes(kind))
  if (kind === 'judge-outage') {
    assert.equal(result.matrix[0].status, 'unavailable')
    assert.match(result.matrix[0].failure_reason, /no complete object/)
    return result
  }
  if (!result.matrix[0].converged) {
    assert.equal(result.matrix[0].agreed_answer, null)
    assert.equal(result.matrix[0].adjudicated_correct, null)
    assert.equal(typeof result.matrix[0].comparator_diagnostics.majority_answer, 'string')
  }
  assert.equal(calls.filter(x=>x.options.label.startsWith('verify:')).length,2)
  return result
}
await check('judge-outage')
await check('accepted')
await check('different-hints-same-method',true)
await check('risk-accepted',true)
await check('polluted')
assert.equal((await check('failed')).matrix[0].status, 'unavailable')
assert.equal((await check('no-majority')).matrix[0].status, 'unconverged')
await check('missing')
console.log('6 Native script host-protocol behavior cases passed; installed Workflow platform unavailable.')
await check('blank-reason')
for (const kind of ['risk-other','risk-conflict','risk-duplicate']) await check(kind,true)
console.log('3 Native conflicting or unrelated risk cases passed.')
await check('crlf-accepted')
await check('crlf-accepted', true)
await check('crlf-altered')
await check('crlf-spacing')
console.log('4 line-ending quote cases passed; only CRLF/CR/LF may differ from the original.')

// Scope completeness: a successful sibling cannot hide an unavailable original claim.
// These execute the real script, independently of the six single-claim protocol cases above.
async function checkOriginalClaimRetention(failure) {
  const claims = ['complete-original', 'failed-original'].map(id => ({ id,
    statement: 'Derive the sum of raw integers 17 and 25.', report_format: 'integer', method0: 'addition', method1: 'addition' }))
  const original = 'Read raw integers 17 and 25; decompose 25 as 20+5, compute 17+20=37 and 37+5=42. Exact integer arithmetic applies.'
  let outer = true
  const hostParallel = async tasks => {
    if (outer) {
      outer = false
      const rows = await Promise.all(tasks.map(task => task()))
      if (failure === 'host-null') rows[1] = null
      if (failure === 'changed-row') rows[1].derivation_records[0].transport.raw_output = 'changed'
      if (failure === 'changed-claim') claims[1].statement = 'Changed question.'
      if (failure === 'changed-verdict') saved.get('compare:failed-original').majority_answer = 'different'
      if (failure === 'changed-lane') saved.get('verify:failed-original#0').derivation = 'changed'
      if (failure === 'circular-verdict') saved.get('compare:failed-original').outliers = saved.get('compare:failed-original')
      return rows
    }
    return Promise.all(tasks.map(task => task()))
  }
  const agent = async (prompt, options) => {
    if (options.label.startsWith('verify:')) {
      if (failure === 'throw' && options.label.includes('failed-original')) throw new Error('Actual injected host transport failure')
      return { canonical_answer: '42', derivation: original, confidence: 'high' }
    }
    const ds = JSON.parse(prompt.split('FULL_DERIVATION_RECORDS_JSON:\n')[1].split('\n\n')[0])
    return { majority_answer: '42', majority_size: ds.length, majority_indices: ds.map((_,i)=>i),
      adjudicated_matches_majority: true, all_equivalent: true, outliers: 'none', adjudication_reason: 'Direct integer addition.', correct_answer_adjudicated: '42', method_risk_assessments: [],
      independence_assessments: ds.map((d,index) => ({ index, observed_method: 'exact integer addition',
        input_independent: true, execution_independent: true, construction_independent: true, method_applicable: true, diagnostic: true,
        unresolved_defects: [], evidence: Object.fromEntries(axes.map(axis => [axis, {
          source_span: d.derivation, reason: 'Mock examiner inspects the actual complete raw-operand construction and successful invocation for ' + axis,
        }])) })) }
  }
  const saved = new Map()
  const hostAgent = async (...args) => {
    const d = await agent(...args)
    saved.set(args[1].label, d)
    return d
  }
  const result = await execute({context:'Neutral raw inputs only.',max_iter:0,claims},hostAgent,hostParallel,()=>{},()=>{})
  if (failure === 'changed-claim') {
    assert.equal(result.converged, 0)
    assert(result.matrix.every(r => r.status === 'unavailable' && !r.independent_confirmations))
    return result
  }
  assert.equal(result.total_claims, 2)
  assert.equal(result.matrix.length, 2)
  assert.deepEqual(result.matrix.map(row => row.claim), claims.map(c => c.id))
  assert.equal(result.converged, 1)
  assert.equal(result.converged === result.total_claims, false)
  assert.deepEqual(result.unconverged, ['failed-original'])
  const row = result.matrix[1]
  assert.equal(row.status, 'unavailable')
  assert.equal(row.converged, false)
  assert.equal(row.independent_confirmations, 0)
  assert.deepEqual(row.independence_evidence.accepted_evidence_indices, [])
  assert.equal(row.agreed_answer, null)
  assert.equal(row.adjudicated_correct, null)
  assert.equal(typeof row.failure_reason, 'string')
  assert(row.failure_reason.length > 0)
  return result
}
await checkOriginalClaimRetention('throw')
await checkOriginalClaimRetention('host-null')
for (const mutation of ['changed-row','changed-claim','changed-verdict','changed-lane','circular-verdict'])
  await checkOriginalClaimRetention(mutation)
console.log('2 original-claim failure-retention behavior cases passed; no failed original claim omitted or accepted.')

await check('metadata-construction')
await check('metadata-applicability')
await check('metadata-diagnostic')
await check('transport-anchors-allowed')
console.log('4 body-only scientific-axis and transport-only provenance cases passed.')

// An uneligible agreeing candidate cannot erase two good confirmations; raw cluster cardinality remains exact.
async function checkThreeCandidateCluster(forgeCardinality) {
  const body = 'Read raw operands 17 and 25, compute 17+20=37 then 37+5=42 using exact integer addition; operand mismatches are detectable.'
  const agent = async (prompt, options) => {
    if (options.label.startsWith('verify:') || options.label.startsWith('tiebreak:')) return { canonical_answer:'42',derivation:body,confidence:'high' }
    const ds = JSON.parse(prompt.split('FULL_DERIVATION_RECORDS_JSON:\n')[1].split('\n\n')[0])
    return {majority_answer:'42',majority_indices:ds.map((_,i)=>i),majority_size:forgeCardinality && ds.length===3 ? 2 : ds.length,
      adjudicated_matches_majority:ds.length===3,adjudication_reason: 'Direct integer addition.', correct_answer_adjudicated:'42',all_equivalent:true,outliers:'none',method_risk_assessments:[],
      independence_assessments:ds.map((d,index)=>({index,observed_method:'exact integer addition',input_independent:true,execution_independent:true,
        construction_independent:index!==2,method_applicable:true,diagnostic:true,unresolved_defects:[],evidence:Object.fromEntries(axes.map(axis=>[axis,{source_span:body,reason:'Mock examiner checks complete raw steps and actual original execution for '+axis}]))}))}
  }
  const result=await execute({context:'Raw inputs only.',max_iter:1,claims:[{id:'three',statement:'Add raw17 and25.',report_format:'integer'}]},agent,fs=>Promise.all(fs.map(f=>f())),()=>{},()=>{})
  const row=result.matrix[0]
  assert.equal(row.converged,!forgeCardinality)
  assert.equal(row.independent_confirmations,forgeCardinality ? 0 : 2)
  assert.deepEqual(row.independence_evidence.accepted_evidence_indices,forgeCardinality ? [] : [0,1])
}
await checkThreeCandidateCluster(false)
await checkThreeCandidateCluster(true)
console.log('2 exact raw-cardinality and eligible-confirmation protocol cases passed.')

// Full visible request capacity is enforced before any comparator host invocation.
async function checkCapacity(kind) {
  const complete = 'Use neutral raw operands and derive the exact result with explicit domain and diagnostic limits.' + (kind === 'byte-budget' ? '\nComplete original λ step.'.repeat(20000) : '')
  let comparisons = 0
  const agent = async (prompt, options) => {
    if (options.label.startsWith('verify:')) return { canonical_answer:'42', derivation:complete, confidence:'high', transport:{capture:'author JSON cannot create a capture'} }
    comparisons++
    const ds = JSON.parse(prompt.split('FULL_DERIVATION_RECORDS_JSON:\n')[1].split('\n\n')[0])
    assert(ds.every(d => d.derivation === complete))
    return {majority_answer:'42',majority_size:2,majority_indices:[0,1],adjudicated_matches_majority:true,
      adjudication_reason: 'Direct integer addition.', correct_answer_adjudicated:kind === 'output-budget' ? 'x'.repeat(40000) : '42',all_equivalent:true,outliers:'none',method_risk_assessments:[],
      independence_assessments:ds.map((d,index) => ({index,observed_method:'direct addition',input_independent:true,execution_independent:true,construction_independent:true,method_applicable:true,diagnostic:true,unresolved_defects:[],
        evidence:Object.fromEntries(axes.map(axis=>[axis,{source_span:d.derivation.slice(0,160),reason:'The injected host examiner inspects complete original raw evidence for '+axis}]))}))}
  }
  const config = {context:'Neutral original input.',max_iter:0,claims:[{id:'capacity',statement:'Derive from raw inputs.',report_format:'integer'}]}
  if (kind === 'token-window') Object.assign(config,{context_tokens:41000,context_bytes:200000})
  if (kind === 'invalid-budget') Object.assign(config,{context_tokens:0})
  const result = await execute(config,agent,fs=>Promise.all(fs.map(f=>f())),()=>{},()=>{})
  const row = result.matrix[0]
  assert.equal(row.converged,kind === 'small')
  assert.equal(comparisons,['small','output-budget'].includes(kind) ? 1 : 0)
  assert.equal(row.comparator_diagnostics.request_capacity.capture_observation,'unavailable')
  assert.equal(row.comparator_diagnostics.request_capacity.compaction_witness,'unavailable')
  if (kind !== 'small') {
    assert.equal(row.independent_confirmations, 0)
    assert.equal(row.verification, 'unavailable')
    assert.equal(row.failure_reason, row.comparator_diagnostics.request_capacity.reason)
    assert.equal(row.outliers, null)
  }
}
for (const kind of ['small','byte-budget','token-window','invalid-budget','output-budget']) await checkCapacity(kind)

// Long material in this executor: no capture of reads exists, so it is unavailable as content not completely
// read, before any comparator call, and the complete lane text is kept, never cut.
async function checkNativeLongMaterialUnavailable() {
  const complete = 'Use neutral raw operands and derive the exact result.' + '\nComplete original λ step.'.repeat(20000)
  let comparisons = 0
  const agent = async (prompt, options) => {
    if (options.label.startsWith('verify:')) return { canonical_answer:'42', derivation:complete, confidence:'high' }
    comparisons++
    return null
  }
  const result = await execute({context:'Neutral original input.',max_iter:0,claims:[{id:'long',statement:'Derive from raw inputs.',report_format:'integer'}]},agent,fs=>Promise.all(fs.map(f=>f())),()=>{},()=>{})
  const row = result.matrix[0]
  assert.equal(comparisons, 0)
  assert.equal(row.converged, false)
  assert.equal(row.independent_confirmations, 0)
  assert.match(row.comparator_diagnostics.request_capacity.reason, /^Content not completely read: .*cannot show which file bytes a comparator was returned; nothing is truncated\.$/)
  assert(row.derivation_records.every(d => d.derivation === complete))
}
await checkNativeLongMaterialUnavailable()
console.log('1 native long-material read-coverage-unavailable case passed.')
console.log('5 full original request/window/output Native capacity cases passed; token/capture/compaction witness unavailable.')


// Claim-control types are checked before the actual host dispatch boundary.
for (const [key, values] of [['requires_method_diversity', ['true', 1, null, [], {}]], ['method_diversity_risk', [true, 1, null, [], {}]], ['decimal_semantics', [true, 'other', null, [], {}]]]) {
  for (const value of values) {
    let calls = 0
    const claim = {id:'invalid-controls',statement:'Derive from raw inputs.',report_format:'integer',[key]:value}
    const result = await execute({claims:[claim],max_iter:0},async()=>{calls++;throw new Error('must not dispatch')},fs=>Promise.all(fs.map(f=>f())),()=>{},()=>{})
    assert.equal(calls,0)
    assert.equal(result.total_claims,1)
    assert.deepEqual(result.unconverged,['invalid-controls'])
    const row=result.matrix[0]
    assert.equal(row.status,'unavailable')
    assert.equal(row.independent_confirmations,0)
    assert.equal(row.agreed_answer,null)
    assert.equal(row.adjudicated_correct,null)
  }
}
console.log('15 invalid claim-control cases rejected before host dispatch; literal boolean positive cases retained above.')

// The comparator packet carries each lane's text once as derivation and once inside transport.raw_output;
// no other field repeats it (assessment_source is no longer shipped). Input/execution spans may come from
// the derivation, the summary, or the transport record as encoded or as decoded values; construction may not.
const PACKET_ANCHOR = 'PACKET_COPY_ANCHOR'
async function packetRun(spans, reply = {}, change = () => {}, controls = {}) {
  let packet = null
  const body = 'Read raw operands 17 and 25; expand 25=20+5, add 17+20=37 then 37+5=42; exact integers detect a one-unit error.\n' + 'Original intermediate step.\n'.repeat(50) + PACKET_ANCHOR
  const claim = { ...controls, id: 'packet', statement: 'Compute the sum of raw integers 17 and 25.', report_format: 'integer' }
  const agent = async (prompt, options) => {
    // The summary carries a quote and a newline: JSON-escaped inside raw_output, so only the summary source matches it.
    if (options.label.startsWith('verify:')) return { canonical_answer: '42', derivation: body, derivation_summary: 'Navigation "summary"\nonly', confidence: 'high', ...(typeof reply === 'function' ? reply(options.label) : reply) }
    packet = { text: prompt, records: JSON.parse(prompt.split('FULL_DERIVATION_RECORDS_JSON:\n')[1].split('\n\n')[0]) }
    assert(options.schema.required.includes('adjudication_reason'))
    assert(options.schema.properties.independence_assessments.items.required.includes('observed_method'))
    const verdict = { majority_answer: '42', majority_size: 2, majority_indices: [0, 1], adjudicated_matches_majority: true, all_equivalent: true,
      outliers: 'none', adjudication_reason: 'Direct integer addition.', correct_answer_adjudicated: '42', method_risk_assessments: [],
      independence_assessments: packet.records.map((d, index) => ({ index, observed_method: 'exact integer addition', input_independent: true,
        execution_independent: true, construction_independent: true, method_applicable: true, diagnostic: true, unresolved_defects: [],
        evidence: Object.fromEntries(axes.map(axis => [axis, { source_span: spans(d)[axis] ?? body.slice(0, 120),
          reason: 'The mock examiner inspects the complete actual lane material and transport for ' + axis }])) })) }
    change(verdict)
    return verdict
  }
  const result = await execute({ context: 'Neutral raw inputs only.', max_iter: 0, claims: [claim] }, agent, fs => Promise.all(fs.map(f => f())), () => {}, () => {})
  return { row: result.matrix[0], packet, body }
}
async function checkPacketCopies() {
  const { row, packet } = await packetRun(() => ({}))
  assert.equal(row.converged, true)
  for (const record of packet.records) {
    const copies = Object.fromEntries(Object.entries(record).map(([k, v]) => [k, JSON.stringify(v).split(PACKET_ANCHOR).length - 1]).filter(([, n]) => n > 0))
    assert.deepEqual(copies, { derivation: 1, transport: 1 })
    assert(!('assessment_source' in record))
  }
  assert.equal(packet.text.split(PACKET_ANCHOR).length - 1, 2 * packet.records.length)
}
await checkPacketCopies()
// The native host protocol observes no capture stream: agent() returns one object. The packet's transport
// therefore holds exactly the runtime-owned request and raw output, and carries no captured_records to
// inline or reference, even when the reply claims a capture of its own.
async function checkNativeCapturedRecords() {
  const { row, packet } = await packetRun(() => ({}), { transport: { captured_records: { 'attempt_1.events.jsonl': '{"type":"result"}' } } })
  assert.equal(row.converged, true)
  for (const record of packet.records) {
    assert.deepEqual(Object.keys(record.transport).sort(), ['execution_id', 'exit_code', 'raw_output', 'request', 'tool_exposure'])
    assert.deepEqual(Object.fromEntries(Object.entries(record).map(([k, v]) => [k, JSON.stringify(v).split(PACKET_ANCHOR).length - 1]).filter(([, n]) => n > 0)), { derivation: 1, transport: 1 })
  }
}
await checkNativeCapturedRecords()
async function checkSpanSources(axis, pick, converged) {
  const { row } = await packetRun(d => ({ [axis]: pick(d) }))
  assert.equal(row.converged, converged, `${axis}: ${converged ? 'accepted' : 'refused'}`)
}
await checkSpanSources('input', d => d.derivation_summary, true)                       // summary (quote + newline)
await checkSpanSources('execution', d => JSON.stringify(d.transport).slice(0, 60), true) // transport as the packet encodes it
await checkSpanSources('input', d => d.transport.request.prompt, true)                   // decoded transport value
await checkSpanSources('execution', d => 'text in no lane material at all', false)
await checkSpanSources('construction', d => d.derivation_summary, false)                 // body only for the scientific axes
await checkSpanSources('construction', d => d.transport.request.prompt, false)
console.log('1 native packet copy-count case, 1 native no-capture transport case and 6 input/execution span-source cases passed.')

for (const key of ['correct_answer_adjudicated', 'adjudication_reason', 'majority_answer', 'observed_method']) {
  for (const value of [undefined, null, 42, false, '  ', ...(key === 'observed_method' ? [] : ['(unadjudicated — unavailable)'])]) {
    const { row } = await packetRun(() => ({}), {}, verdict => {
      const record = key === 'observed_method' ? verdict.independence_assessments[1] : verdict
      if (value === undefined) delete record[key]
      else record[key] = value
    })
    assert.equal(row.converged, false)
    assert.equal(row.adjudicated_correct, null)
    assert.equal(row.agreed_answer, null)
    assert.equal(row.cross_family_confirmations, 0)
    assert.equal(row.independent_confirmations, 0)
  }
}
for (const change of [v => {v.correct_answer_adjudicated = '43'}, v => {v.correct_answer_adjudicated = 'f(42)'},
  v => {v.adjudicated_matches_majority = false}, v => {v.independence_assessments.unshift({index: 1})}]) {
  const { row } = await packetRun(() => ({}), {}, change)
  assert.equal(row.converged, false)
  assert.deepEqual(row.independence_evidence.accepted_evidence_indices, [])
  assert.equal(row.agreed_answer, null)
  assert(JSON.parse(row.comparator_diagnostics.raw_response).majority_indices.length === 2)
}
for (const decimal_semantics of ['exact', 'approximate']) {
  const { row, packet } = await packetRun(() => ({}), {}, v => {v.adjudication_reason = 'Regroup the two exact inputs.'}, { decimal_semantics })
  assert.equal(row.converged, true)
  assert.equal(row.adjudication_reason, 'Regroup the two exact inputs.')
  assert.equal(row.cross_family_confirmations, 0)
  assert(packet.text.includes(`Decimal literals in this claim are ${decimal_semantics}.`))
  assert(packet.records.every(d => d.transport.request.prompt.includes(`Decimal literals in this claim are ${decimal_semantics}.`)))
}
console.log('Native canonical answer, method, reason and decimal controls passed.')

for (const [left, right, answer, accepted] of [
  ['3/8', '−3/8', '3/8', false], ['3/8', '−0.375', '3/8', false], ['−0.375', '−3/8', '-3/8', true],
  ['3/8', '3/-8', '3/8', false], ['3/8', '-3 / 8', '3/8', false], ['3/8', '-3 / -8', '3/8', true],
  ['3/8', '1/0', '3/8', false], ['1/0', '1/0', '1/0', false], ['3/8', 'NaN', '3/8', false],
  ['3/8', '1 / -00', '3/8', false], ['+inf', '+inf', '+inf', false], ['f(x)', 'f(x)', 'f(x)', true],
  ['1', '2', '1', false], ['2', '1', '1', false], ['1', '2/2', '1', true], ['1', '1', '1.0', true],
  ['9007199254740992', '9007199254740993', '9007199254740992', false],
  ['1.00000000000000000001', '1', '1', false], ['1', '1', '1E+0', true],
]) {
  const { row } = await packetRun(() => ({}), label => ({ canonical_answer: label.endsWith('#0') ? left : right }),
    v => { v.majority_answer = left; v.correct_answer_adjudicated = answer }, {decimal_semantics: 'exact'})
  assert.equal(row.converged, accepted)
  assert.equal(row.independent_confirmations, accepted ? 2 : 0)
  assert.equal(row.agreed_answer, accepted ? left : null)
}
console.log('Native exact scalar conflict and equivalent representation controls passed.')

for (const fields of [{}, {method_diversity_risk: '  '}]) {
  let calls = 0
  const claim = {id:'undeclared', statement:'Derive from inputs.', report_format:'integer', requires_method_diversity:true, ...fields}
  const result = await execute({claims:[claim],max_iter:0},async()=>{calls++},fs=>Promise.all(fs.map(f=>f())),()=>{},()=>{})
  assert.equal(calls,0)
  assert.match(result.matrix[0].failure_reason,/method_diversity_risk/)
}
console.log('Missing and blank required risks rejected before Native dispatch.')

{
  const { row } = await packetRun(() => ({}), {}, v => {
    v.independence_assessments.push({index: 999, observed_method: 'unexecuted'})
  })
  assert(row.converged)
  assert.deepEqual(row.independence_evidence.method_diversity, ['exact integer addition'])
}
{
  const claim = {id:'a', statement:'Read the literal "{}: \\" and proceed.', report_format:'integer', requires_method_diversity:false}
  const raw = JSON.stringify({claims:[claim], max_iter:0})
  let calls = 0
  const test = input => execute(input, async () => { calls++; return null }, fs => Promise.all(fs.map(f=>f())), ()=>{}, ()=>{})
  const invalid = await test({claims:[null, claim, {...claim, id:' a '}, {...claim, id:'b',statement:' '}, {id:'c', report_format:'integer'}]})
  assert.equal(invalid.matrix.length, 5)
  assert(invalid.matrix.every(r => !r.converged && r.failure_reason))
  const duplicate = await test(raw.replace('"requires_method_diversity":', '"requires_method_diversit\\u0079":true,"requires_method_diversity":'))
  assert.match(duplicate.matrix[0].failure_reason, /Repeated JSON key/)
  assert.equal(calls, 0)
  const absent = await test(raw)
  assert.match(absent.matrix[0].failure_reason, /No derivations/)
  assert.equal(calls, 2)
  const failed = await execute(raw, async (_, options) => options.label.startsWith('verify:')
    ? {canonical_answer:'42',derivation:'Explicit integer sum from the raw operands.',confidence:'high'} : null,
    fs=>Promise.all(fs.map(f=>f())), ()=>{}, ()=>{})
  assert.match(failed.matrix[0].failure_reason, /Host comparator/)
  assert.equal(failed.matrix[0].verification, 'unavailable')
  assert.equal(failed.matrix[0].total_derivations, 2)
}
console.log('Native claim identity, duplicate keys, unavailable diagnostics and executed methods passed.')

{
  let calls = 0
  const invoke = async () => { calls++ }
  const claim = { id: 'neutral', statement: 'Compute the sum.', report_format: 'integer' }
  const parallel = fs => Promise.all(fs.map(f => f()))
  const missing = await executeHost({claims:[claim], blind:true}, invoke, parallel, ()=>{}, ()=>{})
  assert.match(missing.matrix[0].failure_reason, /agent.blind/)
  const files = await execute({claims:[{...claim, verified_inputs:[]}]}, invoke, parallel, ()=>{}, ()=>{})
  assert.match(files.matrix[0].failure_reason, /verified_inputs/)
  assert.equal(calls, 0)
  const accepted = (await check('accepted')).matrix[0]
  assert.equal(accepted.cross_family_confirmations, 0)
  assert.deepEqual(accepted.independence_evidence.model_family_diversity, [])
  assert(accepted.derivation_records.every(d => d.transport.tool_exposure === 'host_prompt_only'))
}
console.log('Native non-browsing capability and unknown family checks passed.')

for (const supports of [false, null, 'true', true]) {
  const { row } = await packetRun(() => ({}), {}, v => {
    v.independence_assessments[0].answer_support = {
      supports_canonical_answer: supports, reason: 'The concluding step agrees with the stated integer.',
      source_span: '37+5=42',
    }
  })
  assert.equal(row.converged, supports === true)
  assert.equal(row.independent_confirmations, supports === true ? 2 : 0)
}
console.log('Native matrix freshness and contradictory answer support controls passed.')
