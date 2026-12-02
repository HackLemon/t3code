#!/usr/bin/env python3
"""Convert local Antigravity conversations into Claude Code transcripts.

T3 Code imports Claude Code, Codex and Pi history, but not Antigravity's. This writes each
Antigravity conversation as a Claude Code session file under the Claude projects folder of the
workspace it ran in, so T3 Code's own import (Settings > About > Welcome page) picks it up and
groups it by project. Only the visible user and assistant text is kept: no tool calls, no
reasoning, no attachments.

Dry run by default; pass --write to create the files. Rerunning overwrites the same files, since
a conversation keeps its Antigravity ID as its session ID.
"""

import argparse
import datetime
import json
import os
import re
import sqlite3
import urllib.parse
import uuid

STEP_USER_INPUT = 14
STEP_PLANNER_RESPONSE = 15
# Claude Code only resumes sessions whose ID is a UUID of version 1-8.
SESSION_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


def read_varint(data, pos):
    result = shift = 0
    while True:
        byte = data[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7
        if shift > 70:
            raise ValueError("varint too long")


def fields(data):
    """Top-level fields of a protobuf message as (number, wire type, value), or [] if malformed."""
    out = []
    pos = 0
    try:
        while pos < len(data):
            key, pos = read_varint(data, pos)
            number, wire = key >> 3, key & 7
            if number == 0:
                return []
            if wire == 0:
                value, pos = read_varint(data, pos)
            elif wire == 1:
                value, pos = data[pos : pos + 8], pos + 8
            elif wire == 5:
                value, pos = data[pos : pos + 4], pos + 4
            elif wire == 2:
                length, pos = read_varint(data, pos)
                if pos + length > len(data):
                    return []
                value, pos = data[pos : pos + length], pos + length
            else:
                return []
            out.append((number, wire, value))
    except (IndexError, ValueError):
        return []
    return out


def first(data, number, wire=2):
    for field_number, field_wire, value in fields(data or b""):
        if field_number == number and field_wire == wire:
            return value
    return None


def text(value):
    if not value:
        return ""
    try:
        return value.decode("utf-8").strip()
    except UnicodeDecodeError:
        return ""


def user_text(payload):
    user_input = first(payload, 19)
    if user_input is None:
        return ""
    direct = text(first(user_input, 2))
    if direct:
        return direct
    # Older steps carry the text only as the first item of a list.
    return text(first(first(user_input, 3) or b"", 1))


def assistant_text(payload):
    return text(first(first(payload, 20) or b"", 1))


def created_at(metadata, fallback):
    seconds = first(first(metadata or b"", 1) or b"", 1, wire=0)
    if not seconds or seconds < 1_000_000_000:
        return fallback
    return datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc)


def workspace_path(workspace_uris):
    try:
        uris = json.loads(workspace_uris)
    except (TypeError, ValueError):
        uris = [workspace_uris]
    uri = uris[0] if isinstance(uris, list) and uris else ""
    if not isinstance(uri, str) or not uri.startswith("file://"):
        return ""
    path = urllib.parse.unquote(uri[len("file://") :]).rstrip("/")
    # Claude Code records the resolved path, so a symlinked workspace must resolve the same way.
    return os.path.realpath(path) if path and os.path.isdir(path) else ""


def read_only(path):
    return sqlite3.connect(f"file:{urllib.parse.quote(path)}?mode=ro", uri=True)


def convert(conversation_db, session_id, cwd, title, model, version):
    """Returns the transcript lines and message count, or None when there is nothing to keep."""
    connection = read_only(conversation_db)
    try:
        steps = connection.execute(
            "select idx, step_type, metadata, step_payload from steps order by idx"
        ).fetchall()
    finally:
        connection.close()

    records = []
    parent = None
    clock = datetime.datetime.fromtimestamp(os.path.getmtime(conversation_db), datetime.timezone.utc)
    roles = set()
    for index, step_type, metadata, payload in steps:
        if step_type == STEP_USER_INPUT:
            role, body = "user", user_text(payload)
        elif step_type == STEP_PLANNER_RESPONSE:
            role, body = "assistant", assistant_text(payload)
        else:
            continue
        if not body:
            continue
        clock = created_at(metadata, clock + datetime.timedelta(seconds=1))
        record_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"antigravity:{session_id}:{index}"))
        record = {
            "parentUuid": parent,
            "isSidechain": False,
            "type": role,
            "uuid": record_id,
            "timestamp": clock.strftime("%Y-%m-%dT%H:%M:%S.") + f"{clock.microsecond // 1000:03d}Z",
            "userType": "external",
            "cwd": cwd,
            "sessionId": session_id,
            "version": version,
            "gitBranch": "",
            "importedFrom": "antigravity",
        }
        if role == "user":
            record["message"] = {"role": "user", "content": body}
        else:
            record["message"] = {
                "id": "msg_" + uuid.uuid5(uuid.NAMESPACE_URL, record_id).hex[:24],
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": [{"type": "text", "text": body}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 0, "output_tokens": 0},
            }
        records.append(record)
        roles.add(role)
        parent = record_id

    if roles != {"user", "assistant"}:
        return None
    lines = [json.dumps(record, ensure_ascii=False) for record in records]
    lines.append(
        json.dumps(
            {"type": "custom-title", "customTitle": title, "sessionId": session_id},
            ensure_ascii=False,
        )
    )
    return lines, len(records)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--antigravity-home", default=os.path.expanduser("~/.gemini/antigravity"))
    parser.add_argument("--claude-home", default=os.path.expanduser("~/.claude"))
    parser.add_argument(
        "--fallback-cwd",
        help="Existing folder for conversations that have no workspace (default: skip them).",
    )
    parser.add_argument("--model", default="claude-opus-5-5", help="Model recorded on replies.")
    parser.add_argument("--claude-version", default="2.1.330")
    parser.add_argument(
        "--title-prefix",
        default="",
        help="Text put before each title to mark where it came from (default: none).",
    )
    parser.add_argument("--write", action="store_true", help="Create the files (default: dry run).")
    args = parser.parse_args()

    summaries_db = os.path.join(args.antigravity_home, "conversation_summaries.db")
    connection = read_only(summaries_db)
    try:
        summaries = {
            row[0]: row
            for row in connection.execute(
                "select conversation_id, title, workspace_uris, parent_conversation_id "
                "from conversation_summaries"
            )
        }
    finally:
        connection.close()

    conversations_dir = os.path.join(args.antigravity_home, "conversations")
    written = skipped = 0
    per_project = {}
    for name in sorted(os.listdir(conversations_dir)):
        if not name.endswith(".db"):
            continue
        session_id = name[: -len(".db")]
        summary = summaries.get(session_id)
        reason = None
        if not SESSION_ID.match(session_id):
            reason = "ID is not a resumable UUID"
        elif summary is None:
            reason = "no summary"
        elif summary[3]:
            reason = "subagent conversation"
        cwd = ""
        if reason is None:
            cwd = workspace_path(summary[2]) or (
                os.path.realpath(args.fallback_cwd) if args.fallback_cwd else ""
            )
            if not cwd:
                reason = "no workspace"
        result = None
        if reason is None:
            title = args.title_prefix + ((summary[1] or "").strip() or "Untitled")
            result = convert(
                os.path.join(conversations_dir, name),
                session_id,
                cwd,
                title,
                args.model,
                args.claude_version,
            )
            if result is None:
                reason = "no user or assistant text"
        if reason is not None:
            skipped += 1
            print(f"skip   {session_id}  {reason}")
            continue

        lines, message_count = result
        # Claude Code names a project folder after its path, every other character replaced.
        folder = os.path.join(args.claude_home, "projects", re.sub(r"[^A-Za-z0-9]", "-", cwd))
        target = os.path.join(folder, session_id + ".jsonl")
        if args.write:
            os.makedirs(folder, exist_ok=True)
            with open(target, "w", encoding="utf-8") as handle:
                handle.write("\n".join(lines) + "\n")
        written += 1
        per_project[cwd] = per_project.get(cwd, 0) + 1
        print(f"{'write' if args.write else 'would'}  {session_id}  {message_count:4d} messages  {cwd}")

    print()
    for cwd, count in sorted(per_project.items(), key=lambda item: -item[1]):
        print(f"{count:4d}  {cwd}")
    print(f"{written} conversations {'written' if args.write else 'to write'}, {skipped} skipped")
    if not args.write:
        print("Dry run: nothing was created. Pass --write to create the files.")


if __name__ == "__main__":
    main()
