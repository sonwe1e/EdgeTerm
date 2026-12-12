"""Run with uv run --no-project --with z3-solver scripts/prove-invariants.py.

These are mathematical models of the TS transitions. The Vitest properties
exercise the implementations separately. Indices and sizes are integers.
"""
from z3 import And, Bool, If, Implies, Int, Ints, Not, Or, Solver, sat, unsat


def prove(name, assumptions, conclusion):
    solver = Solver()
    solver.set(timeout=10000)
    solver.add(*assumptions)
    if solver.check() != sat:
        raise AssertionError(f"{name} has inconsistent or undecidable premises")
    solver.add(Not(conclusion))
    result = solver.check()
    if result != unsat:
        raise AssertionError(f"{name} {solver.model() if result == sat else result}")
    print(f"proved {name}")


# storeLayout.clampStripIndex + placeTab, where n and p describe the
# destination AFTER removing the dragged tab if it was already there.
n, p, request, i = Ints("n p request i")
pinned, arriving = Bool("pinned"), Bool("arriving")
length = n + If(arriving, 0, 1)
pins = p + If(And(pinned, Not(arriving)), 1, 0)
floor = If(pinned, 0, pins)
ceiling = If(pinned, pins - If(arriving, 0, 1), length)
bounded = If(request > ceiling, ceiling, request)
clamped = If(bounded < floor, floor, bounded)
at = If(clamped > n, n, clamped)
# An arbitrary output row either holds the insertion or maps back to a sibling.
old_index = If(i < at, i, i - 1)
actual = If(i == at, pinned, old_index < p)
prove("drag preserves the pinned prefix",
      [0 <= p, p <= n, 0 <= i, i <= n],
      And(0 <= at, at <= n, actual == (i < p + If(pinned, 1, 0))))

# toggleTabPinned counts only the other pins of this pane.
at = If(pinned, 0, p)
actual = If(i == at, pinned, If(i < at, i, i - 1) < p)
prove("toggle preserves the pinned prefix",
      [0 <= p, p <= n, 0 <= i, i <= n],
      actual == (i < p + If(pinned, 1, 0)))

# workspaceSnapshot.layout has already rejected duplicate leaf IDs.
# Partition the two sets of pane IDs into their three disjoint regions.
common, stale, missing = Ints("common stale missing")
regions = [common >= 0, stale >= 0, missing >= 0]
prove("pruning plus equal counts implies identical pane sets",
      regions + [common == common + missing], missing == 0)
solver = Solver()
solver.add(*regions, common + stale == common + missing, missing > 0)
if solver.check() != sat:
    raise AssertionError("expected a counterexample to the old check")
print("old count-only check", solver.model())

# parseShortcuts. For an arbitrary physical chord C, winning claims are
# unique. With no explicit claim, ownership is inherited from the base.
a, b, winner = Ints("a b winner")
base_a, base_b = Bool("base_a"), Bool("base_b")
claims_a, claims_b = Bool("claims_a"), Bool("claims_b")
unbound_a, unbound_b = Bool("unbound_a"), Bool("unbound_b")
claimed = Bool("claimed")
def keeps(command, base, explicit, unbound):
    candidate = Or(explicit, And(base, Not(unbound)))
    return And(candidate, Or(Not(claimed), winner == command))


prove("distinct commands cannot both own one chord",
      [a != b, Not(And(base_a, base_b)),
       Implies(Or(claims_a, claims_b), claimed)],
      Not(And(keeps(a, base_a, claims_a, unbound_a),
              keeps(b, base_b, claims_b, unbound_b))))
