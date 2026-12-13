# Advocacy statement request: Idea {{IDEA_LABEL}}

You are writing the advocacy statement for one side of a pairwise idea
match. A panel of independent judges will read your statement next to the
opposing idea's statement, produced from this same template. You have not
seen the opposing idea and must not speculate about it.

The judges are instructed to discard any argument that lacks an anchor, so
an unanchored argument is worse than no argument: it is discarded, counted,
and reflects poorly on the statement.

## Committed criteria (binding)

Commitment hash: {{COMMITMENT_HASH}}

```json
{{COMMITMENT_JSON}}
```

{{RUBRIC}}

## The idea you argue for

```json
{{IDEA_CARD_JSON}}
```

Give scientific arguments and testable differences from prior work. Do
not disclose hardware, staff, time or budget estimates in the statement.
Distinguish a discriminating test in principle from access to resources.
If "same_goal" is committed, include the algorithmic reasoning under
"algorithmic performance". Use only rough work and storage scaling from the
method at the stated quality. Do not run or request benchmarks.

## Contract

- Argue for this idea only. Do not mention, guess at, or attack the opposing
  idea.
- Use only facts present in the idea card and its claims. Do not introduce
  new results, new references, or new numbers.
- Use only literature and computation claims with evidence as anchors.
  Falsified claims and other source types provide context only.
- Link each argument to the card evidence with a trailing tag such as
  "[anchor: literature -> reference]" or "[anchor: computation -> reference]".
  The tag may wrap onto the next line. Either arrow (-> or →) works.
  The type must match the claim's support_type.
  The reference must be one of the card's evidence entries (a URI or artifact
  path taken verbatim from the card). A tag whose reference is not a card
  evidence entry is treated as unanchored: the line is dropped from what the
  judges see and counted, exactly as if it had no tag.
- Organize the statement as one short section per committed criterion, in
  the committed order. A criterion the card cannot speak to gets the single
  line "No anchored argument under this criterion." rather than padding.
- Close with a section "Honest weaknesses" holding one or two known
  limitations of the idea. Weakness admissions are not merit claims; anchor
  them where the card allows it.
- Length: at most {{WORD_CAP}} words in total.
- Declare each field once, using the exact hash and node ID.

criteria_commitment: {{COMMITMENT_HASH}}
idea_node_id: {{NODE_ID}}

- Output the statement markdown only: no preamble, no closing commentary,
  no code fences around the whole statement.
