# Constrained solutions

Use this check when a restriction on the solution also changes how the equations are tested. State whether it is a defining physical constraint, a quotient by redundant directions, or an approximation to the original problem. A permitted reaction force or a redundant equation need not vanish separately.

1. Write down the trial space and the test space, including the pairing and metric. Count independent equations and free coefficients after every restriction. Identify the functional that determines each remaining amplitude. Verify that the imposed coefficient condition represents the intended condition on the reconstructed solution.
2. At the computed solution, evaluate the original equations before projection. Separate tested directions from those removed or replaced. Record both on a common physical scale, with a fixed fallback for vanishing denominators. For a legitimate constraint, check the admissible reaction or compatibility relation. For an approximation, propagate the remaining defect to the requested quantity or bound it at the required accuracy.
3. Use an independent test that couples to the omitted direction and a negative control that changes that component while preserving the retained checks. When a diagnostic is invariant under rescaling, vary a relative amplitude while preserving the overall normalization. A change invisible to the diagnostic but visible to the requested quantity requires another check.
4. To attribute an improvement when both spaces changed, compare the two trial choices against the two test choices at matched inputs and resolution, wherever the combinations are well posed. Reuse equivalent completed evaluations. Verify a successful correction at held-out settings and limit the conclusion to the measured quantity and domain.

## Minimal counterexample

Let $r(x,y)=(x-1,y-2)$ and use trial vectors $(a,0)$. Testing only the first component gives $a=1$ with a vanishing projected residual. The omitted component is $-2$. Changing the second datum leaves the first test unchanged. A claim about $x$ alone survives this control. A claim about $x+y$ fails if the original two equations determine the target. If the problem prescribes $y=0$ and the second component represents a reaction, the target and the applicable test both change.
