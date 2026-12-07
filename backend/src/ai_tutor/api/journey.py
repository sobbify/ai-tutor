"""Practice API used by the React app (contract: src/api/httpApi.ts). Everything is the learner's own."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, File, Form, HTTPException, Request, Response, UploadFile, status
from pydantic import Field

from ..deps import DB, CurrentLearner, limit, state
from ..models import Learner
from ..schemas import (
    Camel,
    CertificateOut,
    EnglishTestOut,
    GroupCreateIn,
    GroupJoinIn,
    GroupStatusOut,
    HeardOut,
    HomeOut,
    MomentOut,
    OnboardingIn,
    PreferencesIn,
    PreferencesOut,
    ProgressOut,
    ReplyOut,
    RunOut,
    StartRunIn,
    StoryOut,
    SummaryOut,
    TestAnswerIn,
    TestAnswerOut,
    TestSkipIn,
)
from ..services import english, groups
from ..services import learner as svc
from ..services.content import to_public
from ..services.evaluator import EvaluationUnavailable
from ..services.heard import check_token, make_token
from ..services.journey import Journey
from ..services.listen import SpeechUnavailable
from ..services.voice import VoiceUnavailable

router = APIRouter(prefix="/api/tutor", tags=["practice"])

ALLOWED_AUDIO = {"audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/aac"}
AUDIO_RESPONSES: dict[int | str, dict[str, Any]] = {200: {"content": {"audio/wav": {}}, "description": "PCM16 WAV"}}


def journey(request: Request, db: DB, learner: Learner) -> Journey:
    st = state(request)
    return Journey(db, learner, tz=st.settings.school_timezone, ref_salt=st.link_secret)


REPLY_ID = r"^[A-Za-z0-9-]{8,64}$"  # the app's UUID for one recorded reply (resend-safe)


async def _transcript(request: Request, data: bytes | None, mime: str | None, typed: str | None) -> str:
    """Her words: Saaras' transcript of the recording. Only the offline demo (the rules checker, no Saaras)
    uses the browser's own transcript, so the real checker can never be fed typed text."""
    st = state(request)
    if st.transcriber is None:
        return (typed or "").strip() if st.evaluator.name == "rules" else ""
    if data is None:
        return ""
    try:
        return await st.transcriber.transcribe(data, mime or "audio/webm")
    except SpeechUnavailable:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Couldn’t hear that just now. Please try again.") from None


# ---- the onboarding English test -------------------------------------------------------------------------

TEST_TOKEN_MOMENT = "english-test"  # noqa: S105 - not a secret: heard tokens for test answers name this instead of a moment


def tests(request: Request, db: DB, learner: Learner) -> english.EnglishTests:
    if learner.consented_at is None:
        raise HTTPException(status.HTTP_428_PRECONDITION_REQUIRED, "Please read and accept how VANI works first")
    st = state(request)
    marker = st.test_marker or english.RuleTestMarker()
    return english.EnglishTests(db, learner, marker, teacher_ref=journey(request, db, learner).teacher_ref())


@router.get("/english-test", response_model=EnglishTestOut)
async def english_test(request: Request, db: DB, learner: CurrentLearner) -> EnglishTestOut:
    return await tests(request, db, learner).status()


@router.post("/english-test/start", response_model=EnglishTestOut)
async def start_english_test(request: Request, db: DB, learner: CurrentLearner) -> EnglishTestOut:
    """Start the test, or carry on with the one she started. Once taken, it can't be taken again."""
    return await tests(request, db, learner).start()


@router.post("/english-test/listen", response_model=HeardOut)
async def listen_test_answer(
    request: Request,
    db: DB,
    learner: CurrentLearner,
    question_id: Annotated[str, Form(max_length=64)],
    transcript: Annotated[str | None, Form(max_length=2000)] = None,
    audio: Annotated[UploadFile | None, File()] = None,
) -> HeardOut:
    """Her recorded answer → her words exactly as heard, with a heard token. Two recordings per question
    (the first, and "Record again" once); her words can't be edited in the test."""
    limit(request, "replies", f"learner:{learner.id}")
    data, mime = await _read_audio(request, audio)
    t = tests(request, db, learner)
    await t.can_hear(question_id)  # the current question, and a recording left, before Saaras
    st = state(request)
    words = (await _transcript(request, data, mime, transcript)).strip()  # a failure (502) costs no try
    if not words and data is not None and st.transcriber is None and st.evaluator.name == "rules":
        words = english.DEMO_ANSWERS.get(question_id, "")  # the offline demo
    if not words:  # nothing caught: no try used, she simply records again
        return HeardOut(transcript="", heard_token="")
    await t.heard(question_id)
    token = make_token(st.link_secret, learner.uid, TEST_TOKEN_MOMENT, question_id, words)
    return HeardOut(transcript=words, heard_token=token)


@router.post("/english-test/skip", response_model=TestAnswerOut)
async def skip_english_test_question(
    body: TestSkipIn, request: Request, db: DB, learner: CurrentLearner
) -> TestAnswerOut:
    """When recording keeps failing on a question: skip it (never scored; at most twice a test)."""
    limit(request, "replies", f"learner:{learner.id}")
    return await tests(request, db, learner).skip(body.question_id)


@router.post("/english-test/answers", response_model=TestAnswerOut)
async def answer_english_test(body: TestAnswerIn, request: Request, db: DB, learner: CurrentLearner) -> TestAnswerOut:
    """Mark her answer (exactly as heard: an edited answer is refused) and choose the next question."""
    limit(request, "replies", f"learner:{learner.id}")
    st = state(request)
    edited = check_token(
        st.link_secret, learner.uid, TEST_TOKEN_MOMENT, body.question_id, body.heard_token, body.transcript
    )
    if edited is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "Please record your answer again.")
    if edited:
        raise HTTPException(422, "Answers can’t be edited in the test.")
    try:
        return await tests(request, db, learner).answer(body.question_id, body.transcript)
    except EvaluationUnavailable:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Couldn’t check that answer. Please try again.") from None


# ---- home, onboarding, preferences --------------------------------------------------------------


@router.get("/home", response_model=HomeOut)
async def home(request: Request, db: DB, learner: CurrentLearner) -> HomeOut:
    return await svc.home(journey(request, db, learner))


@router.post("/onboarding", response_model=PreferencesOut)
async def onboarding(body: OnboardingIn, db: DB, learner: CurrentLearner) -> PreferencesOut:
    """Plain consent (FR-2) and her hardest moment (FR-5). Audio is never recorded or stored."""
    return await svc.onboard(db, learner, body)


@router.get("/preferences", response_model=PreferencesOut)
async def get_preferences(learner: CurrentLearner) -> PreferencesOut:
    return svc.preferences(learner)


@router.put("/preferences", response_model=PreferencesOut)
async def put_preferences(body: PreferencesIn, db: DB, learner: CurrentLearner) -> PreferencesOut:
    return await svc.update_preferences(db, learner, body)


@router.delete("/me/data", status_code=status.HTTP_204_NO_CONTENT)
async def delete_my_data(db: DB, learner: CurrentLearner) -> Response:
    """FR-39: delete her practice history, stories and hidden profile."""
    await svc.delete_my_data(db, learner)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---- moments & runs -----------------------------------------------------------------------------


@router.get("/progress", response_model=ProgressOut)
async def progress(request: Request, db: DB, learner: CurrentLearner) -> ProgressOut:
    return await journey(request, db, learner).progress()


@router.get("/moments/{moment_id}", response_model=MomentOut)
async def moment(moment_id: str, request: Request, db: DB, learner: CurrentLearner) -> MomentOut:
    return to_public(await journey(request, db, learner).moment(moment_id))


@router.get("/moments/{moment_id}/run", response_model=RunOut | None)
async def get_run(moment_id: str, request: Request, db: DB, learner: CurrentLearner) -> RunOut | Response:
    run = await journey(request, db, learner).current_run(moment_id)
    return run if run else Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/moments/{moment_id}/run", response_model=RunOut)
async def start_run(
    moment_id: str, request: Request, db: DB, learner: CurrentLearner, body: StartRunIn | None = None
) -> RunOut:
    body = body or StartRunIn()
    return await journey(request, db, learner).start(moment_id, restart=body.restart, quick=body.quick)


async def _read_audio(request: Request, audio: UploadFile | None) -> tuple[bytes | None, str | None]:
    """A recorded reply or story from the upload path: checked for format and size."""
    if audio is None:
        return None, None
    mime = (audio.content_type or "").split(";")[0].strip().lower()
    if mime not in ALLOWED_AUDIO:
        raise HTTPException(status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "Unsupported audio format")
    max_bytes = int(state(request).settings.max_audio_mb * 1024 * 1024)
    data = await audio.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "That reply is too long")
    return data or None, mime


@router.post("/moments/{moment_id}/listen", response_model=HeardOut)
async def listen_reply(
    moment_id: str,
    request: Request,
    db: DB,
    learner: CurrentLearner,
    turn_id: Annotated[str, Form(max_length=64)],
    transcript: Annotated[str | None, Form(max_length=2000)] = None,
    audio: Annotated[UploadFile | None, File()] = None,
) -> HeardOut:
    """Upload path, step 1: her recorded reply → Saaras' words, exactly as heard, and a heard token. She
    reads them, may fix anything misheard, and sends them to /replies. Nothing is checked or stored here.
    (The realtime path does the same on /ws/practice/{id}.)"""
    limit(request, "replies", f"learner:{learner.id}")
    data, mime = await _read_audio(request, audio)
    j = journey(request, db, learner)
    ctx = await j.line_context(moment_id, turn_id)  # consent, and the line is current, before Saaras
    st = state(request)
    words = (await _transcript(request, data, mime, transcript)).strip()
    if not words and data is not None and st.transcriber is None and st.evaluator.name == "rules":
        words = ctx.demo_reply  # the offline demo, with no speech recognition at all
    if not words:
        return HeardOut(transcript="", heard_token="")
    token = make_token(st.link_secret, learner.uid, moment_id, turn_id, words)
    return HeardOut(transcript=words, heard_token=token)


class ReplyIn(Camel):
    turn_id: str = Field(min_length=1, max_length=64)
    transcript: str = Field(max_length=2000)
    heard_token: str | None = Field(default=None, max_length=120)
    reply_id: str | None = Field(default=None, pattern=REPLY_ID)


@router.post("/moments/{moment_id}/replies", response_model=ReplyOut)
async def submit_reply(moment_id: str, body: ReplyIn, request: Request, db: DB, learner: CurrentLearner) -> ReplyOut:
    """Step 2: the words she read (and maybe fixed) are checked once, and the conversation goes on.

    ``heard_token`` (from /listen or the socket) shows she said it: required whenever the server has speech
    recognition, so typed text can never be sent without speaking first. If she changed the words, the reply
    is stored as typed. Every guard runs on what she sends, edited or not. ``reply_id`` (a UUID the app makes
    per reply) makes a resend safe: a reply already received returns its saved result, never checked twice."""
    limit(request, "replies", f"learner:{learner.id}")
    st = state(request)
    j = journey(request, db, learner)
    if body.reply_id and (saved := await j.resent(moment_id, body.reply_id)) is not None:
        return saved
    edited = False
    if body.heard_token:
        checked = check_token(st.link_secret, learner.uid, moment_id, body.turn_id, body.heard_token, body.transcript)
        if checked is None:
            raise HTTPException(status.HTTP_409_CONFLICT, "Please record your reply again.")
        edited = checked
    elif st.transcriber is not None or st.evaluator.name != "rules":
        raise HTTPException(status.HTTP_409_CONFLICT, "Please record your reply again.")
    return await j.reply(
        moment_id,
        st.evaluator,
        turn_id=body.turn_id,
        transcript=body.transcript,
        typed=edited,
        reply_id=body.reply_id,
    )


@router.get("/moments/{moment_id}/summary", response_model=SummaryOut)
async def summary(moment_id: str, request: Request, db: DB, learner: CurrentLearner) -> SummaryOut:
    return await journey(request, db, learner).summary(moment_id)


# ---- voice ----------------------------------------------------------------------------------------


class VoiceIn(Camel):
    text: str = Field(min_length=1, max_length=400)


async def _voice(request: Request, db: DB, learner: Learner, text: str) -> Response:
    limit(request, "voice", f"learner:{learner.id}")
    service = state(request).voice
    if not service.enabled:
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    profile = await service.allowed(db, learner, text)
    if profile is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nothing to play")
    try:
        return Response(await service.wav(text, profile), media_type="audio/wav")
    except VoiceUnavailable:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Voice is not available right now") from None


@router.post(
    "/voice",
    response_class=Response,
    responses={**AUDIO_RESPONSES, 204: {"description": "Voice is switched off on this server"}},
)
async def voice(body: VoiceIn, request: Request, db: DB, learner: CurrentLearner) -> Response:
    """A parent's line the app shows (a published line, or the parent's adaptive reply) in Sarvam Bulbul's
    voice, English only. Anything else is refused: VANI herself communicates through text only.

    204 = voice is switched off on this server (offline mode): the browser uses its own voice.
    """
    return await _voice(request, db, learner, body.text.strip())


# ---- "Tell me what happened" (FR-18) ---------------------------------------------------------------


@router.get("/stories", response_model=list[StoryOut])
async def stories(db: DB, learner: CurrentLearner) -> list[StoryOut]:
    return await svc.stories(db, learner)


@router.post("/stories", response_model=StoryOut)
async def tell_story(
    request: Request,
    db: DB,
    learner: CurrentLearner,
    transcript: Annotated[str | None, Form(max_length=3000)] = None,
    audio: Annotated[UploadFile | None, File()] = None,
) -> StoryOut:
    """Spoken story, recorded and uploaded (when the realtime socket /ws/story is unavailable)."""
    if learner.consented_at is None:
        raise HTTPException(status.HTTP_428_PRECONDITION_REQUIRED, "Please read and accept how VANI works first")
    limit(request, "replies", f"learner:{learner.id}")
    data, mime = await _read_audio(request, audio)
    if data is None and not (transcript or "").strip():
        raise HTTPException(422, "We didn’t catch anything. Please try again.")
    st = state(request)
    words = await _transcript(request, data, mime, transcript)
    try:
        ref = journey(request, db, learner).teacher_ref()
        result = await st.story_coach.coach(words, audio=data is not None, teacher_ref=ref)
    except EvaluationUnavailable:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Couldn’t read that just now. Please try again.") from None
    return await svc.save_story(
        db, learner, result, typed=False, evaluator=st.story_coach.name, tz=st.settings.school_timezone
    )


@router.delete("/stories/{story_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_story(story_id: int, db: DB, learner: CurrentLearner) -> Response:
    await svc.delete_story(db, learner, story_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---- certificate (FR-23) ---------------------------------------------------------------------------


@router.get("/certificate", response_model=CertificateOut)
async def certificate(request: Request, db: DB, learner: CurrentLearner) -> CertificateOut:
    """Only she sees it; sharing is her choice (downloaded or shared from her phone)."""
    return await svc.certificate(journey(request, db, learner))


# ---- practice groups ------------------------------------------------------------------------------


@router.get("/group", response_model=GroupStatusOut)
async def my_group(request: Request, db: DB, learner: CurrentLearner) -> GroupStatusOut:
    return await groups.status_for(db, learner, state(request).settings.school_timezone)


@router.post("/group", response_model=GroupStatusOut, status_code=status.HTTP_201_CREATED)
async def create_group(body: GroupCreateIn, request: Request, db: DB, learner: CurrentLearner) -> GroupStatusOut:
    limit(request, "groups", learner.uid)
    return await groups.create(db, learner, body.name, state(request).settings.school_timezone)


@router.post("/group/join", response_model=GroupStatusOut)
async def join_group(body: GroupJoinIn, request: Request, db: DB, learner: CurrentLearner) -> GroupStatusOut:
    limit(request, "groups", learner.uid)  # codes can't be guessed by trying many
    return await groups.join(db, learner, body.code, state(request).settings.school_timezone)


@router.post("/group/leave", status_code=status.HTTP_204_NO_CONTENT)
async def leave_group(db: DB, learner: CurrentLearner) -> Response:
    await groups.leave(db, learner)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
