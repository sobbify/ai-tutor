"""Practice journey: the programme, runs (full or "Rehearse now"), replies, progress and summaries."""

from __future__ import annotations

import hashlib
import time
from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import date

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..db import utcnow
from ..models import Learner, Moment, Reply, Run, Turn
from ..schemas import (
    Feedback,
    GrammarFix,
    ImprovedItem,
    LearnerOut,
    MomentProgress,
    MomentRef,
    PractiseItem,
    ProgressOut,
    ReplyOut,
    RunOut,
    ScoreMove,
    Slip,
    SnowflakesEarned,
    SummaryOut,
    Trends,
)
from . import english
from . import programme as prog
from . import snowflakes as sf
from .content import public_turn, published_moments
from .evaluator import (
    HISTORY_LINES,
    PARENT_REACTIONS,
    UNKIND,
    Evaluation,
    EvaluationUnavailable,
    Evaluator,
    LineContext,
    split_sentences,
)
from .improve import improved_words

# ---- One answer per line ------------------------------------------------------------------------
#
# Each line is answered once. A reply without a slip gets "Well said!" and the parent says the next line.
# A reply with a slip is shown corrected straight away, the conversation goes on as if she had said the
# corrected reply, and the parent asks one extra, related question (the checker writes it), so she gets
# another go. Extra questions are added while the conversation has fewer than programme.MAX_RESPONSES (15)
# lines, never more. Replies that aren't part of the conversation (off topic, rude) or weren't heard are
# not stored: she says the line again.
#
# Replies saved before this change may have the outcomes "retry" and "moved_on": both are shown as
# "corrected".

# Fixed lines, shown as text only (never written by the model, never spoken). {name} is the parent.
REDIRECT_TEXT = "Oops, let’s stay in our conversation! Please reply to {name}, just as you would at school."
RUDE_TEXT = "Please don’t be rude. Speak to {name} with compassion, and try again."
REACTION_FALLBACK = "Okay, ma'am."  # before the extra question when the checker's reaction can't be used
EXTRA_ID = "extra~{n}"  # extra lines' ids within a run ("~" never appears in a lesson's line ids)


def shown_outcome(outcome: str | None) -> str:
    """The outcome as the app knows it (older replies: retry and moved_on were both corrected later)."""
    if outcome in ("retry", "moved_on"):
        return "corrected"
    return outcome or "next"


def reaction(follow_up: str) -> str:
    """The parent's short reaction at the start of the checker's line (pre-recorded), else a fixed one."""
    first = split_sentences(follow_up)[0] if follow_up else ""
    known = {x.lower(): x for x in PARENT_REACTIONS}
    return known.get(first.lower(), REACTION_FALLBACK)


@dataclass
class RunView:
    run: Run

    def attempts(self, turn_id: str) -> list[Reply]:
        return [r for r in self.run.replies if r.turn_id == turn_id]

    def latest(self, turn_id: str) -> Reply | None:
        a = self.attempts(turn_id)
        return a[-1] if a else None

    def first(self, turn_id: str) -> Reply | None:
        a = self.attempts(turn_id)
        return a[0] if a else None


def slips_of(raw: object) -> list[Slip]:
    """Stored extra slips (JSON), skipping anything malformed."""
    out: list[Slip] = []
    for item in raw if isinstance(raw, list) else []:
        try:
            out.append(Slip.model_validate(item))
        except ValueError:
            continue
    return out


def slip_pairs(r: Reply) -> list[tuple[str, str]]:
    """Every slip in a stored reply as (wrong, better)."""
    if not r.fix_better:
        return []
    return [(r.fix_wrong or "", r.fix_better), *((m.wrong, m.better) for m in slips_of(r.more_fixes))]


def improved_since(before: Reply | None, after: Reply) -> list[str]:
    """Words she fixed in `after` that were slips in `before` (an earlier try at the same line)."""
    if before is None or not (pairs := slip_pairs(before)):
        return []
    return improved_words(before.transcript, pairs, after.transcript)


def reply_out(r: Reply, previous: Reply | None = None, *, added_line: bool = False) -> ReplyOut:
    """A stored reply as the app sees it: her words, every slip, and (corrected) her reply fixed."""
    outcome = shown_outcome(r.outcome)
    fix = GrammarFix(wrong=r.fix_wrong or "", better=r.fix_better) if r.fix_better else None
    return ReplyOut(
        improved=improved_since(previous, r),
        id=r.id,
        turn_id=r.turn_id,
        transcript=r.transcript,
        attempt=r.attempt,
        feedback=Feedback(
            heard=True,
            positives=r.positives,
            fix=fix,
            tip=r.tip if fix else None,
            category=r.category if fix else None,
            more_fixes=slips_of(r.more_fixes) if fix else [],
            corrected=r.corrected if fix else None,
        ),
        typed=r.typed,
        outcome=outcome,
        mistakes_count=(1 + len(slips_of(r.more_fixes))) if r.fix_better else 0,
        answer=(r.answer or r.corrected or r.fix_better) if outcome == "corrected" else None,
        added_line=added_line,
        follow_up=r.follow_up or None,
    )


class Journey:
    def __init__(
        self,
        db: AsyncSession,
        learner: Learner,
        *,
        tz: str = "Asia/Kolkata",
        ref_salt: str = "",
    ) -> None:
        self.db = db
        self.learner = learner
        self.tz = tz
        self.ref_salt = ref_salt
        self._moments: list[Moment] | None = None

    # ---- loading ------------------------------------------------------------------------

    async def moments(self) -> list[Moment]:
        if self._moments is None:
            self._moments = await published_moments(self.db)
        return self._moments

    async def moment(self, moment_id: str) -> Moment:
        m = next((m for m in await self.moments() if m.id == moment_id), None)
        if m is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Moment not found")
        return m

    async def runs(self, moment_id: str, *, lock: bool = False) -> list[Run]:
        """Her runs of a moment. ``lock``: hold them (PostgreSQL row lock) until this request commits, so two
        tabs or a resent reply are handled one after the other, and read them fresh."""
        query = (
            select(Run)
            .where(Run.learner_id == self.learner.id, Run.moment_id == moment_id)
            .options(selectinload(Run.replies))
            .order_by(Run.run_number)
        )
        if lock:
            query = query.execution_options(populate_existing=True)
            if self.db.get_bind().dialect.name == "postgresql":
                query = query.with_for_update(of=Run)
        rows = await self.db.scalars(query)
        return list(rows)

    async def all_runs(self) -> dict[str, list[Run]]:
        rows = await self.db.scalars(
            select(Run)
            .where(Run.learner_id == self.learner.id)
            .options(selectinload(Run.replies))
            .order_by(Run.run_number)
        )
        out: dict[str, list[Run]] = {}
        for r in rows:
            out.setdefault(r.moment_id, []).append(r)
        return out

    def today(self) -> date:
        return prog.local_today(self.tz)

    async def state(self, runs_by_moment: dict[str, list[Run]] | None = None) -> prog.ProgrammeState:
        runs_by_moment = runs_by_moment if runs_by_moment is not None else await self.all_runs()
        programme = [m for m in await self.moments() if m.kind == "programme"]
        done = all(self.completed(runs_by_moment.get(m.id, [])) for m in programme)
        return prog.programme_state(await prog.practice_days(self.db, self.learner), self.today(), done)

    # ---- rules -------------------------------------------------------------------------------

    @staticmethod
    def completed(runs: list[Run]) -> bool:
        return any(r.completed and r.kind == "full" for r in runs)

    async def unlocked(self, m: Moment, runs_by_moment: dict[str, list[Run]] | None = None) -> bool:
        """Anytime moments and the first chat are always open. Programme moments open in order: each one
        once she has finished the one before it ("Finish Morning Greeting to open"). Her hardest moment,
        if she named one, is open from the start."""
        if m.kind != "programme" or m.id == self.learner.hardest_moment_id:
            return True
        runs_by_moment = runs_by_moment if runs_by_moment is not None else await self.all_runs()
        earlier = [x for x in await self.moments() if x.kind == "programme" and x.position < m.position]
        return all(self.completed(runs_by_moment.get(x.id, [])) for x in earlier)

    @staticmethod
    def grammar(m: Moment, run: Run) -> list[bool]:
        view = RunView(run)
        return [bool((f := view.first(t.id)) and f.fix_better is None) for t in prog.run_turns(m, run)]

    @staticmethod
    def to_run(m: Moment, run: Run) -> RunOut:
        view = RunView(run)
        turns = prog.run_turns(m, run)
        turn_index = min(run.turn_index, len(turns) - 1)  # scripts can shrink in the console
        extra_ids = {str(x.get("id")) for x in run.extra_lines or []}
        added_after = {str(x.get("after")) for x in run.extra_lines or []}
        replies = [
            reply_out(r, a[-2] if len(a := view.attempts(t.id)) > 1 else None, added_line=t.id in added_after)
            for t in turns
            if (r := view.latest(t.id))
        ]
        return RunOut(
            moment_id=m.id,
            run_number=run.run_number,
            turn_index=turn_index,
            turn_ids=[t.id for t in turns],
            extra_turns=[public_turn(t) for t in turns if t.id in extra_ids],
            kind=run.kind,
            replies=replies,
            completed=run.completed,
        )

    # ---- queries ---------------------------------------------------------------------------

    async def progress(self) -> ProgressOut:
        runs_by_moment = await self.all_runs()
        items: list[MomentProgress] = []
        for m in await self.moments():
            if m.kind == "baseline":
                continue  # the first chat is never shown as progress
            runs = runs_by_moment.get(m.id, [])
            full = [r for r in runs if r.kind == "full"]
            done = [r for r in full if r.completed]
            current = next((r for r in full if not r.completed), None)
            if done:
                state = "done"
            elif current:
                state = "in_progress"
            elif await self.unlocked(m, runs_by_moment):
                state = "available"
            else:
                state = "locked"
            total = len(prog.run_turns(m, current)) if current else len([t for t in m.turns if t.min_level == 1])
            items.append(
                MomentProgress(
                    id=m.id,
                    title=m.title,
                    order=m.position,
                    icon=m.icon,
                    kind=m.kind,
                    week=m.week,
                    status=state,
                    responses_total=total,
                    responses_done=min(current.turn_index, total) if current else 0,
                    times_practised=len(done),
                    first_try=self.grammar(m, done[0]) if done else None,
                    latest=self.grammar(m, done[-1]) if done else None,
                    character_name=m.character_name,
                )
            )
        return ProgressOut(
            learner=LearnerOut(first_name=self.learner.first_name),
            moments=items,
            trends=await self.trends(runs_by_moment),
            english=await english.score_out(self.db, self.learner),
        )

    async def trends(self, runs_by_moment: dict[str, list[Run]]) -> Trends:
        """Gentle trends (FR-21): her first sessions against her latest, never a score."""
        baseline = {m.id for m in await self.moments() if m.kind == "baseline"}
        runs = sorted(
            (r for mid, rs in runs_by_moment.items() if mid not in baseline for r in rs if r.replies),
            key=lambda r: r.created_at,
        )

        def stats(rs: list[Run]) -> tuple[float, float] | None:
            replies = [x for r in rs for x in r.replies]
            if not replies:
                return None
            spoken = [x.fillers for x in replies if x.fillers is not None and not x.typed]
            fixes = sum(1 for x in replies if x.fix_better) / len(replies)
            return (sum(spoken) / len(spoken)) if spoken else 0.0, fixes

        def direction(first: float, latest: float) -> str:
            if latest < first * 0.9 - 0.01:
                return "fewer"
            if latest > first * 1.1 + 0.01:
                return "more"
            return "same"

        fixed: set[tuple[str, str]] = set()
        for mid, rs in runs_by_moment.items():
            if mid in baseline:
                continue
            previous: dict[str, RunView] = {}  # kind → the run before, for "since last time"
            for run in sorted(rs, key=lambda r: r.run_number):
                view = RunView(run)
                for turn_id in {r.turn_id for r in run.replies}:
                    opening, final = view.first(turn_id), view.latest(turn_id)
                    if opening and final and final.attempt > 1 and improved_since(opening, final):
                        fixed.add((mid, turn_id))
                    before = previous[run.kind].first(turn_id) if run.kind in previous else None
                    if opening and improved_since(before, opening):
                        fixed.add((mid, turn_id))
                previous[run.kind] = view

        days = await prog.practice_days(self.db, self.learner)
        out = Trends(days_practised=len(days), fillers=None, grammar_slips=None, lines_fixed=len(fixed))
        if len(runs) >= 2:
            first, latest = stats(runs[:2]), stats(runs[-2:])
            if first and latest:
                out.fillers = direction(first[0], latest[0])  # type: ignore[assignment]
                out.grammar_slips = direction(first[1], latest[1])  # type: ignore[assignment]
        return out

    async def current_run(self, moment_id: str) -> RunOut | None:
        m = await self.moment(moment_id)
        runs = await self.runs(m.id)
        run = next((r for r in runs if not r.completed), None) or (runs[-1] if runs else None)
        return self.to_run(m, run) if run else None

    async def summary(self, moment_id: str) -> SummaryOut:
        m = await self.moment(moment_id)
        runs = await self.runs(m.id)
        done = [r for r in runs if r.completed]
        if not done:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Finish this moment to see a summary")
        latest = done[-1]
        full_done = [r for r in done if r.kind == "full"]
        programme = [x for x in await self.moments() if x.kind == "programme"]
        later = [x for x in programme if x.position > m.position]
        nxt = later[0] if later and m.kind == "programme" else None
        first_completion = latest.kind == "full" and len(full_done) == 1
        unlocked = None
        if first_completion:
            # Moments this completion opened (they were locked without it).
            runs_by_moment = await self.all_runs()
            without = {k: v for k, v in runs_by_moment.items() if k != m.id}
            for x in programme:
                if x.id != m.id and await self.unlocked(x, runs_by_moment) and not await self.unlocked(x, without):
                    unlocked = MomentRef(id=x.id, title=x.title)
                    break

        def fixes(run: Run) -> list[PractiseItem]:
            view, items = RunView(run), []
            for t in prog.run_turns(m, run):
                f = view.first(t.id)
                if f and f.fix_better:
                    items.append(
                        PractiseItem(
                            turn_id=t.id,
                            transcript=f.transcript,
                            fix=GrammarFix(wrong=f.fix_wrong or "", better=f.fix_better),
                            tip=f.tip,
                            category=f.category,
                            more_fixes=slips_of(f.more_fixes),
                            corrected=f.corrected,
                        )
                    )
            return items

        previous = [r for r in done[:-1] if r.kind == latest.kind]

        def improvements() -> list[ImprovedItem]:
            """Lines she got right after slipping: on another try in this run, or since last run."""
            items: list[ImprovedItem] = []
            now, then = RunView(latest), RunView(previous[-1]) if previous else None
            for t in prog.run_turns(m, latest):
                first, last = now.first(t.id), now.latest(t.id)
                if not first or not last:
                    continue
                before, when = (first, "again") if last.attempt > 1 and slip_pairs(first) else (None, "")
                if before is None and then is not None:
                    before, when, last = then.first(t.id), "last_time", first
                if before is None or not (words := improved_since(before, last)):
                    continue
                items.append(
                    ImprovedItem(
                        turn_id=t.id,
                        when=when,
                        before=before.transcript,
                        before_wrongs=[w for w, _ in slip_pairs(before) if w],
                        after=last.transcript,
                        words=words,
                    )
                )
            return items

        def went_well(run: Run) -> list[str]:
            """What went well: the first things her replies did right, without repeats (at most two)."""
            view, seen = RunView(run), []
            for t in prog.run_turns(m, run):
                for p in (f.positives if (f := view.first(t.id)) else []) or []:
                    if p and p not in seen:
                        seen.append(p)
            return seen[:2]

        grammar = self.grammar(m, latest)
        return SummaryOut(
            moment_id=m.id,
            title=m.title,
            first_completion=first_completion,
            attempt=len(previous) + 1,
            correct=sum(grammar),
            total=len(grammar),
            previous_correct=sum(self.grammar(m, previous[-1])) if previous else None,
            went_well=went_well(latest),
            unlocked=unlocked,
            next_moment_id=nxt.id if nxt else None,
            practise=fixes(latest),
            previous_practise_count=len(fixes(previous[-1])) if previous else None,
            snowflakes=await self._snowflakes(latest),
            improved=improvements(),
            score=await self._score_move(latest),
        )

    async def _score_move(self, run: Run) -> ScoreMove | None:
        row = await english.run_change(self.db, run)
        if row is None or row.before is None or self.learner.start_score is None:
            return None
        return ScoreMove(before=row.before, after=row.after, start=self.learner.start_score)

    async def _snowflakes(self, run: Run) -> SnowflakesEarned:
        items = sf.run_items(run)
        week = await sf.totals(self.db, [self.learner.id], since_day=sf.week_start(self.today()), tz=self.tz)
        return SnowflakesEarned(earned=sum(i.amount for i in items), items=items, week=week.get(self.learner.id, 0))

    # ---- commands -------------------------------------------------------------------------

    def _require_consent(self) -> None:
        if self.learner.consented_at is None:
            raise HTTPException(status.HTTP_428_PRECONDITION_REQUIRED, "Please read and accept how VANI works first")

    async def start(self, moment_id: str, restart: bool, quick: bool = False) -> RunOut:
        self._require_consent()
        m = await self.moment(moment_id)
        runs_by_moment = await self.all_runs()
        if not await self.unlocked(m, runs_by_moment):
            raise HTTPException(status.HTTP_423_LOCKED, "This moment is still locked")
        if quick and m.kind == "baseline":
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "The first chat can't be rehearsed")
        runs = runs_by_moment.get(m.id, [])
        kind = "quick" if quick else "full"
        existing = next((r for r in runs if not r.completed), None)
        if existing and existing.kind == kind and not restart:
            return self.to_run(m, existing)
        if existing:  # a restart, or switching between full and quick, abandons the unfinished run
            await self.db.delete(existing)
            await self.db.flush()
        state = await self.state(runs_by_moment)
        level = await prog.run_level(self.db, self.learner, m, harder_today=state.harder_today and not quick)
        run = Run(
            learner_id=self.learner.id,
            moment_id=m.id,
            run_number=max((r.run_number for r in runs), default=0) + 1,
            kind=kind,
            level=level,
            replies=[],
        )
        self.db.add(run)
        await self.db.flush()
        return self.to_run(m, run)

    async def _open(self, m: Moment) -> Run:
        run = next((r for r in await self.runs(m.id) if not r.completed), None)
        if run is None:
            raise HTTPException(status.HTTP_409_CONFLICT, "No active practice run")
        return run

    @staticmethod
    def _current_turn(m: Moment, run: Run) -> Turn:
        turns = prog.run_turns(m, run)
        return turns[min(run.turn_index, len(turns) - 1)]

    async def line_context(self, moment_id: str, turn_id: str) -> LineContext:
        """The checker's view of the current line; 404/409 unless ``turn_id`` is the line now."""
        self._require_consent()
        m = await self.moment(moment_id)
        run = await self._open(m)
        turn = self._current_turn(m, run)
        if turn.id != turn_id:
            raise HTTPException(status.HTTP_409_CONFLICT, "That line is no longer current")
        return await self._context(m, run, turn)

    def teacher_ref(self) -> str:
        """A salted hash of the learner for OpenRouter's `user` field (never her name or id)."""
        return hashlib.sha256(f"{self.ref_salt}|ai-tutor|{self.learner.uid}".encode()).hexdigest()[:32]

    @staticmethod
    def asked(m: Moment, run: Run, turn: Turn) -> str:
        """What the parent said for this line: her adaptive follow-up after the line before, else the script."""
        turns = prog.run_turns(m, run)
        i = next((k for k, t in enumerate(turns) if t.id == turn.id), 0)
        if i == 0:
            return turn.parent_line
        before = RunView(run).latest(turns[i - 1].id)
        return (before.follow_up if before and before.outcome != "retry" else None) or turn.parent_line

    async def _past_mistakes(self, run: Run) -> tuple[str, ...]:
        """Her most frequent slips from earlier practices (her words, for the checker to watch for)."""
        rows = await self.db.scalars(
            select(Reply.fix_wrong)
            .join(Run, Reply.run_id == Run.id)
            .where(Run.learner_id == self.learner.id, Run.id != run.id, Reply.fix_wrong.is_not(None))
            .order_by(Reply.id.desc())
            .limit(40)
        )
        counts = Counter(w.strip()[:60] for w in rows if w and w.strip())
        return tuple(w for w, _ in counts.most_common(3))

    async def _context(self, m: Moment, run: Run, turn: Turn) -> LineContext:
        turns = prog.run_turns(m, run)
        i = next((k for k, t in enumerate(turns) if t.id == turn.id), 0)
        view = RunView(run)
        history: list[tuple[str, str]] = []
        for t in turns[:i]:
            final = view.latest(t.id)
            if final is not None:  # after a slip, the conversation went on with her corrected reply
                corrected = shown_outcome(final.outcome) == "corrected" and final.answer
                said = final.answer if corrected and final.answer else final.transcript
                history += [("parent", final.parent_line), ("teacher", said)]
        model_reply = turn.hint_text if turn.hint_kind == "sentence" else " / ".join(turn.hint_options or [])
        lesson = m.lesson or {}
        return LineContext(
            scene=m.scene,
            character_name=m.character_name,
            possessive=m.possessive,
            parent_line=self.asked(m, run, turn),
            model_reply=model_reply or "",
            demo_reply=turn.demo_reply,
            known_fixes=turn.known_fixes,
            praise=turn.praise or "",
            lesson_focus=str(lesson.get("tip") or lesson.get("title") or ""),
            history=tuple(history[-HISTORY_LINES:]),
            past_mistakes=await self._past_mistakes(run),
            next_planned_line=turns[i + 1].parent_line if i + 1 < len(turns) else "",
            last_turn=i + 1 >= len(turns),
            teacher_ref=self.teacher_ref(),
            extra_allowed=m.kind != "baseline" and prog.can_add_line(m, run),
            adaptive=m.kind != "baseline",
        )

    async def resent(self, moment_id: str, reply_id: str) -> ReplyOut | None:
        """The saved result for ``reply_id``, if this reply was already received (no consent check needed:
        it only returns her own saved result)."""
        return await self._resent(await self.moment(moment_id), reply_id)

    async def _resent(self, m: Moment, reply_id: str, runs: list[Run] | None = None) -> ReplyOut | None:
        """The saved result of a reply the app already sent (a retry after a dropped connection)."""
        for run in reversed(runs if runs is not None else await self.runs(m.id)):
            if run.last_reply_id == reply_id and run.last_result:
                return ReplyOut.model_validate(run.last_result)
            row = next((r for r in run.replies if r.reply_id == reply_id), None)
            if row is not None:
                added = any(x.get("after") == row.turn_id for x in run.extra_lines or [])
                out = reply_out(row, added_line=added)
                out.run = self.to_run(m, run)
                return out
        return None

    async def reply(
        self,
        moment_id: str,
        evaluator: Evaluator,
        *,
        turn_id: str,
        transcript: str | None = None,
        hear: Callable[[], Awaitable[str]] | None = None,
        audio: bool = False,
        typed: bool = False,
        reply_id: str | None = None,
    ) -> ReplyOut:
        """Check one reply to the current line and apply what it leads to (next, or corrected with an
        extra question).

        Usually ``transcript`` is what Saaras heard, read (and maybe edited, ``typed``) by her first.
        ``hear``, if given, turns a recording into words; it runs only after consent, the line and the
        reply id have been checked. The run is locked meanwhile and the result saved with it before it is
        returned, so a reload or a lost connection never loses progress, and a resent ``reply_id`` returns
        that saved result without a second check."""
        self._require_consent()
        m = await self.moment(moment_id)
        runs = await self.runs(m.id, lock=True)
        if reply_id and (saved := await self._resent(m, reply_id, runs)) is not None:
            return saved
        run = next((r for r in runs if not r.completed), None)
        if run is None:
            raise HTTPException(status.HTTP_409_CONFLICT, "No active practice run")
        turn = self._current_turn(m, run)
        if turn.id != turn_id:
            raise HTTPException(status.HTTP_409_CONFLICT, "That line is no longer current")
        view = RunView(run)
        attempt = len(view.attempts(turn.id)) + 1
        ctx = await self._context(m, run, turn)
        words = await hear() if hear is not None else (transcript or "")
        started = time.perf_counter()
        try:
            result = await evaluator.evaluate(ctx, words, audio=audio)
        except EvaluationUnavailable:
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Couldn’t check that reply. Please try again.") from None
        latency = int((time.perf_counter() - started) * 1000)
        if not result.heard:
            return ReplyOut(
                id=None,
                turn_id=turn.id,
                transcript=result.transcript,
                attempt=attempt,
                feedback=Feedback(heard=False, positives=[], fix=None),
                outcome="not_heard",
            )
        try:
            if result.status != "on_topic":
                out = await self._redirect(m, run, turn, result, attempt)
            else:
                out = await self._on_topic(
                    m, run, turn, result, ctx, attempt, evaluator.name, latency, reply_id, typed=typed
                )
            run.last_reply_id = reply_id
            run.last_result = out.model_dump(mode="json")
            run.updated_at = utcnow()
            await self.db.flush()
        except IntegrityError:  # another tab (or this reply, resent) saved this try first
            await self.db.rollback()  # expires everything loaded: read the learner and the lesson again
            await self.db.refresh(self.learner)
            self._moments = None
            m = await self.moment(moment_id)
            if reply_id and (saved := await self._resent(m, reply_id, await self.runs(m.id, lock=True))):
                return saved
            raise HTTPException(status.HTTP_409_CONFLICT, "That line is no longer current") from None
        if m.kind != "baseline":
            await prog.mark_practised(self.db, self.learner, self.today())
        # Her audio was only sent to Saaras to be transcribed; it is never stored — just the transcript.
        return out

    async def _redirect(self, m: Moment, run: Run, turn: Turn, result: Evaluation, attempt: int) -> ReplyOut:
        """Not a reply to the parent: a fixed text asks her to reply to the parent (or, when it was rude or
        unsafe, to speak with compassion); the line stays and she tries again."""
        unkind = result.status in UNKIND
        run.redirects += 1
        await self.db.flush()
        return ReplyOut(
            id=None,
            turn_id=turn.id,
            transcript=result.transcript[:2000],
            attempt=attempt,
            feedback=Feedback(heard=True, positives=[], fix=None),
            outcome="redirect",
            reprompt=(RUDE_TEXT if unkind else REDIRECT_TEXT).format(name=m.character_name),
            redirect_reason="rude" if unkind else "off_topic",
            run=self.to_run(m, run),
        )

    async def _on_topic(
        self,
        m: Moment,
        run: Run,
        turn: Turn,
        result: Evaluation,
        ctx: LineContext,
        attempt: int,
        evaluator_name: str,
        latency: int,
        reply_id: str | None,
        *,
        typed: bool = False,
    ) -> ReplyOut:
        previous = RunView(run).latest(turn.id)
        baseline = m.kind == "baseline"
        fix = result.fix
        # The first chat is never marked: it always moves on.
        outcome = "corrected" if fix is not None and result.has_mistakes and not baseline else "next"
        follow_up = result.follow_up or ""
        added = False
        if outcome == "corrected" and result.extra_question and prog.can_add_line(m, run):
            extras = list(run.extra_lines or [])
            extras.append(
                {
                    "id": EXTRA_ID.format(n=len(extras) + 1),
                    "after": turn.id,
                    "parent_line": result.extra_question,
                    "starters": list(result.extra_starters),
                }
            )
            run.extra_lines = extras  # a new list, so the change is saved
            follow_up = f"{reaction(result.follow_up)} {result.extra_question}"
            added = True
        row = Reply(
            run_id=run.id,
            turn_id=turn.id,
            parent_line=ctx.parent_line,
            attempt=attempt,
            transcript=result.transcript[:2000],
            positives=result.positives,
            fix_wrong=fix.wrong if fix else None,
            fix_better=fix.better if fix else None,
            tip=result.tip if fix else None,
            category=(result.category or "grammar") if fix else None,
            more_fixes=[x.model_dump() for x in result.more_fixes] if fix else [],
            corrected=result.corrected if fix else None,
            fillers=None if typed else result.fillers,
            signals=result.signals(),
            typed=typed,
            evaluator=evaluator_name[:20],
            latency_ms=latency,
            reply_id=reply_id,
            outcome=outcome,
            hints=[],
            answer=(result.answer or result.corrected or fix.better) if fix else None,
            follow_up=follow_up or None,
            level=run.response_level,
        )
        run.replies.append(row)
        await self.db.flush()
        await self._advance(m, run)
        out = reply_out(row, previous, added_line=added)
        out.run = self.to_run(m, run)
        return out

    async def _advance(self, m: Moment, run: Run) -> None:
        """This line is done: on to the next one, or the run is complete after the last."""
        turns = prog.run_turns(m, run)
        idx = min(run.turn_index, len(turns) - 1)
        if idx >= len(turns) - 1:
            run.turn_index, run.completed, run.completed_at = idx, True, utcnow()
            await self.db.flush()
            await prog.after_run(self.db, self.learner, m, run)
            await english.after_conversation(self.db, self.learner, m, run)
            await prog.refresh_profile(self.db, self.learner, force=m.kind == "baseline")
            await self._check_certificate()
        else:
            run.turn_index = idx + 1
        await self.db.flush()

    async def _check_certificate(self) -> None:
        if self.learner.certificate_earned_at is None and (await self.state()).complete:
            self.learner.certificate_earned_at = utcnow()
