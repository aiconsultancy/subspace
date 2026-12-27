#!/usr/bin/env python3
"""Opens the aurora fleet's channels on a loopback IRC test server and posts a
fictional Fallow Reach conversation in the Lark ship's channel
(`irc_aurora_conversation.py`).

For Channels screenshots: start `scripts/irc-test-server.sh`, run this, then
capture with `CAPTURE_IRC_CONFIG` naming that server and `CAPTURE_FLEET=1`, so
the issue identifiers resolve through the Issues Space and the pull request
links through the GitHub fixture. Each speaker connects under its own nick,
joins the channel, and stays connected (answering PING) until interrupted, so
the member list is populated and the server keeps the lines as chat history.
The agents (`aurora-*`) register and sign in to the account of their own nick
before they join, as fleet servers require, so their lines carry the account
that Channels needs before it marks a rank; people stay signed out.

  python3 scripts/irc-history-fixture.py --server 127.0.0.1:16667

With --late-after <s>, three more lines reach `#aurora-lark` that many seconds
after the capture build's nick (--nick, default `subspace`) joins it, so a
capture that has another channel in front meanwhile shows them as new. With
--status, `aurora-lark` sets its nick-wide status through `draft/metadata-2`,
as an agent does while it works. With --reactions, people react to some of
the lines (IRCv3 `+draft/react` on a `TAGMSG`), and with --thread as well,
sela reacts with a stop reaction to the running request.

With --sample-data the conversation is the shared sample data's instead, from
`irc_sample_conversation.py`: people and the captain of `#example-beacon` on the
Customer portal. Capture it with `CAPTURE_SAMPLE_DATA=1` and the nick `ada`. It
takes --status, --thread and --reactions.
"""

import argparse
import re
import socket
import threading
import time

import irc_aurora_conversation
import irc_sample_conversation

# The tag of a captain's progress on a request.
PROGRESS = '+stargate/progress'


def channels_for(talk, nick):
    """The channels each fixture nick sits in. Here and below `talk` is the
    conversation to play, one of the irc_*_conversation modules."""
    return [name for name in talk.TOPICS if name == f'#{talk.PREFIX}starbase'
            or (is_agent(talk, nick) and name == f'#{talk.PREFIX}command')
            or name == talk.SHIP_CHANNELS.get(nick) or (name == talk.CHANNEL and nick in dict(talk.LINES))]


def is_agent(talk, nick):
    return nick.startswith(talk.PREFIX)


def sign_in(nick):
    """NickServ lines that register `nick`'s account on the fresh test server,
    or sign in to it when a previous run registered it. Fixture-only words."""
    secret = f'{nick}-fixture'
    return f'PRIVMSG NickServ :REGISTER {secret}\r\nPRIVMSG NickServ :IDENTIFY {nick} {secret}\r\n'


def connect(talk, server, nick, caps=()):
    host, port = server.rsplit(':', 1)
    sock = socket.create_connection((host, int(port)), timeout=10)
    # Requested before NICK, so registration waits for CAP END.
    request = f'CAP REQ :{" ".join(caps)}\r\n' if caps else ''
    finish = 'CAP END\r\n' if caps else ''
    sock.sendall(f'{request}NICK {nick}\r\nUSER {nick} 0 * :{nick}\r\n{finish}'.encode())
    buffer = b''
    while b' 001 ' not in buffer:
        chunk = sock.recv(4096)
        if not chunk:
            raise SystemExit(f'{nick}: the server closed the connection')
        buffer += chunk
        for line in buffer.split(b'\r\n'):
            if line.startswith(b'PING'):
                sock.sendall(b'PONG' + line[4:] + b'\r\n')
    check_caps(nick, caps, buffer)
    if is_agent(talk, nick):
        sock.sendall(sign_in(nick).encode())
    sock.sendall(f'JOIN {",".join(channels_for(talk, nick))}\r\n'.encode())
    sock.settimeout(None)
    return sock


def check_caps(nick, caps, received):
    """Stops unless the server acknowledged every capability `nick` asked
    for: a NAK, or no ACK naming each, ends the fixture with the reason."""
    if not caps:
        return
    acked = set()
    for line in received.decode(errors='replace').split('\r\n'):
        if ' CAP ' in line and ' NAK ' in line:
            raise SystemExit(f'{nick}: the server refused the capabilities: {line}')
        if ' CAP ' in line and ' ACK ' in line:
            acked.update(line.rsplit(':', 1)[-1].split())
    missing = [cap for cap in caps if cap not in acked]
    if missing:
        raise SystemExit(f'{nick}: the server did not acknowledge {" ".join(missing)}')


def keep_alive(sock):
    try:
        while chunk := sock.recv(4096):
            for line in chunk.split(b'\r\n'):
                if line.startswith(b'PING'):
                    sock.sendall(b'PONG' + line[4:] + b'\r\n')
    except OSError:
        pass


# Lines a socket's reader took but did not use, with the incomplete line
# after them, by socket, for the next reader of that socket: the late-lines watcher must still see a JOIN that
# arrived while the threads were being played.
UNREAD = {}
# How long to wait for the server to echo a request with its message ID.
ECHO_DEADLINE = 15


def late_lines(talk, sock, socks, nick, delay, late):
    """Waits for `nick` to join the ship channel on `sock`, then, after
    `delay` seconds, posts the late lines there. Lines an earlier reader
    left unread on `sock` are seen first."""
    channel = talk.CHANNEL.encode()

    def handle(line):
        if line.startswith(b'PING'):
            sock.sendall(b'PONG' + line[4:] + b'\r\n')
        elif joined_channel(line, nick, channel):
            time.sleep(delay)
            for speaker, text in late:
                socks[speaker].sendall(f'PRIVMSG {talk.CHANNEL} :{text}\r\n'.encode())
                time.sleep(0.4)
            print(f'posted {len(late)} late lines to {talk.CHANNEL}', flush=True)

    unread, buffer = UNREAD.pop(sock, ([], b''))
    try:
        for line in unread:
            handle(line)
        while chunk := sock.recv(4096):
            buffer += chunk
            lines = buffer.split(b'\r\n')
            buffer = lines.pop()
            for line in lines:
                handle(line)
    except OSError:
        pass


def joined_channel(line, nick, channel):
    """Match JOIN in either the ordinary or extended IRC form."""
    if line.startswith(b'@'):
        line = line.partition(b' ')[2]
    prefix, separator, params = line.partition(b' JOIN ')
    return (separator and prefix.startswith(f':{nick}!'.encode())
            and params.split(b' ', 1)[0].removeprefix(b':') == channel)


def await_msgid(talk, sock, text):
    """Reads `sock` until the server echoes `text` back, and returns the
    message ID it gave it. Needs `echo-message` and `message-tags`. Every
    other line it reads is kept for the socket's next reader. Gives up with
    the reason after ECHO_DEADLINE seconds."""
    unread, buffer = UNREAD.pop(sock, ([], b''))
    deadline = time.monotonic() + ECHO_DEADLINE
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            raise SystemExit(f'no tagged echo of {text!r} within {ECHO_DEADLINE} s')
        sock.settimeout(left)
        try:
            chunk = sock.recv(4096)
        except socket.timeout:
            continue
        finally:
            sock.settimeout(None)
        if not chunk:
            raise SystemExit('the server closed the connection before echoing the request')
        buffer += chunk
        lines = buffer.split(b'\r\n')
        buffer = lines.pop()
        for at, line in enumerate(lines):
            if line.startswith(b'PING'):
                sock.sendall(b'PONG' + line[4:] + b'\r\n')
                continue
            decoded = line.decode(errors='replace')
            if f'PRIVMSG {talk.CHANNEL} :{text}' in decoded and (found := re.search(r'msgid=([^; ]+)', decoded)):
                UNREAD[sock] = (unread + lines[at + 1:], buffer)
                return found.group(1)
            unread.append(line)


def react(talk, sock, msgid, reaction):
    """One IRCv3 reaction to `msgid` in the ship channel."""
    sock.sendall(f'@+draft/react={reaction};+draft/reply={msgid} TAGMSG {talk.CHANNEL}\r\n'.encode())


def play_threads(talk, socks, attributed=False):
    """Each request in the THREADS of `talk`, the captain's progress on it and its replies.
    Returns the requests' message IDs."""
    requests = []
    for thread in talk.THREADS:
        ask = thread['attributed' if attributed else 'ask']
        socks[talk.ASKER].sendall(f'PRIVMSG {talk.CHANNEL} :{ask}\r\n'.encode())
        request = await_msgid(talk, socks[talk.ASKER], ask)
        requests.append(request)
        for stage, wait in thread['steps']:
            time.sleep(wait)
            tags = f'@{PROGRESS}={stage};+draft/reply={request}'
            socks[talk.CAPTAIN].sendall(f'{tags} NOTICE {talk.CHANNEL} :Progress: {stage}\r\n'.encode())
        replies = []
        for speaker, text, parent in thread['replies']:
            time.sleep(1.2)
            to = replies[parent] if parent is not None else request
            socks[speaker].sendall(f'@+draft/reply={to} PRIVMSG {talk.CHANNEL} :{text}\r\n'.encode())
            replies.append(await_msgid(talk, socks[speaker], text))
    print(f'played {len(talk.THREADS)} threads in {talk.CHANNEL}', flush=True)
    return requests


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--server', default='127.0.0.1:16667')
    parser.add_argument('--nick', default='subspace', help="the capture build's nick")
    parser.add_argument('--late-after', type=float, help='seconds after the capture build joins')
    parser.add_argument('--comms', action='store_true', help='send mentions to the capture nick')
    parser.add_argument('--status', action='store_true', help="set aurora-lark's status")
    parser.add_argument('--repeats', action='store_true', help='name NAV-1 and pull request 492 again')
    parser.add_argument('--thread', action='store_true', help='play two requests with progress and replies')
    parser.add_argument('--attributed', action='store_true', help='use attributed requests with --thread')
    parser.add_argument('--reactions', action='store_true', help='react to some lines, and to the running request')
    parser.add_argument('--decision', action='store_true', help='post a recorded decision question')
    parser.add_argument('--sample-data', action='store_true', help="play the shared sample data's conversation")
    options = parser.parse_args()
    aurora_only = options.late_after is not None or options.comms or options.repeats or options.attributed or options.decision
    if options.sample_data and aurora_only:
        parser.error('--sample-data takes only --status, --thread and --reactions')
    talk = irc_sample_conversation if options.sample_data else irc_aurora_conversation
    if not options.server.startswith('127.0.0.1:'):
        raise SystemExit('Use a loopback server, 127.0.0.1:<port>.')
    caps = {talk.CAPTAIN: ('draft/metadata-2',)} if options.status else {}
    tagged = ('message-tags', 'echo-message')
    talkers = tuple({speaker for thread in talk.THREADS for speaker, _, _ in thread['replies']} | {talk.ASKER, talk.CAPTAIN})
    taggers = talk.SPEAKERS if options.reactions else talkers if options.thread else ()
    if options.decision and talk.CAPTAIN not in taggers:
        taggers += (talk.CAPTAIN,)
    for nick in taggers:
        caps[nick] = tuple(caps.get(nick, ())) + tagged
    socks = {nick: connect(talk, options.server, nick, caps.get(nick, ())) for nick in talk.SPEAKERS}
    if options.status:
        socks[talk.CAPTAIN].sendall(f'METADATA * SET status :{talk.STATUS}\r\n'.encode())
    time.sleep(1)
    for name, topic in talk.TOPICS.items():
        # The first to join holds the channel's operator status, which +t needs.
        first = next(nick for nick in talk.SPEAKERS if name in channels_for(talk, nick))
        socks[first].sendall(f'TOPIC {name} :{topic}\r\n'.encode())
    ids = []
    for nick, text in talk.LINES + (talk.REPEATS if options.repeats else ()):
        socks[nick].sendall(f'PRIVMSG {talk.CHANNEL} :{text}\r\n'.encode())
        ids.append(await_msgid(talk, socks[nick], text) if options.reactions else None)
        time.sleep(1.2)
    if options.decision:
        socks[talk.CAPTAIN].sendall(
            f'@+stargate/decision-question=D-00003-SUB PRIVMSG {talk.CHANNEL} :Decision requested: D-00003-SUB\r\n'.encode(),
        )
    print(f'posted the lines to {talk.CHANNEL}', flush=True)
    for index, nick, reaction in talk.REACTIONS if options.reactions else ():
        react(talk, socks[nick], ids[index], reaction)
        time.sleep(0.3)
    requests = play_threads(talk, socks, options.attributed) if options.thread else []
    if options.reactions and requests and talk.STOP_REACTION:
        nick, reaction = talk.STOP_REACTION
        react(talk, socks[nick], requests[-1], reaction)
        print(f'{nick} reacted {reaction} to the running request', flush=True)
    watcher = 'mira' if options.late_after is not None else None
    threads = [threading.Thread(target=keep_alive, args=(sock,), daemon=True)
               for nick, sock in socks.items() if nick != watcher]
    if watcher:
        late = tuple((speaker, text.format(nick=options.nick)) for speaker, text in talk.COMMS) if options.comms else talk.LATE
        threads.append(threading.Thread(target=late_lines, daemon=True,
                                        args=(talk, socks[watcher], socks, options.nick, options.late_after,
                                              late + (talk.LATE_REPEATS if options.repeats else ()))))
    for thread in threads:
        thread.start()
    try:
        for thread in threads:
            thread.join()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
