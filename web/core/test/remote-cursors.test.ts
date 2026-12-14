import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { remoteCursorsOf } from "../src/remote-cursors";

const sync = (a: Y.Doc, b: Y.Doc) => Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

/** A local doc plus one remote peer whose awareness reaches the local one. */
function room(text = "hello world") {
  const local = new Y.Doc();
  const remote = new Y.Doc();
  remote.getText("code").insert(0, text);
  sync(remote, local);
  const me = new Awareness(local);
  const peer = new Awareness(remote);
  const relay = () => applyAwarenessUpdate(me, encodeAwarenessUpdate(peer, [peer.clientID]), "test");
  const ytext = local.getText("code");
  const at = (i: number) => Y.createRelativePositionFromTypeIndex(remote.getText("code"), i);
  return { local, remote, me, peer, relay, ytext, at };
}

describe("remoteCursorsOf", () => {
  it("lists a remote caret with its user", () => {
    const r = room();
    r.peer.setLocalState({ user: { name: "Cold Start", color: "#ff8800" }, cursor: { anchor: r.at(2), head: r.at(5) } });
    r.relay();
    expect(remoteCursorsOf(r.me, r.ytext)).toEqual([
      { clientId: r.peer.clientID, name: "Cold Start", color: "#ff8800", colorLight: "#ff880033", anchor: 2, head: 5 },
    ]);
  });

  it("skips the local client", () => {
    const r = room();
    r.me.setLocalState({ user: { name: "Me", color: "#ff8800" }, cursor: { anchor: r.at(1), head: r.at(1) } });
    expect(remoteCursorsOf(r.me, r.ytext)).toEqual([]);
  });

  it("skips peers without a cursor", () => {
    const r = room();
    r.peer.setLocalState({ user: { name: "A", color: "#ff8800" }, cursor: null });
    r.relay();
    expect(remoteCursorsOf(r.me, r.ytext)).toEqual([]);
  });

  it("skips malformed cursors instead of throwing", () => {
    const r = room();
    for (const cursor of [{}, { anchor: 1, head: 2 }, { anchor: { item: "x" }, head: { type: 7 } }, "junk"]) {
      r.peer.setLocalState({ user: { name: "A", color: "#ff8800" }, cursor });
      r.relay();
      expect(remoteCursorsOf(r.me, r.ytext)).toEqual([]);
    }
  });

  it("follows edits made before the caret", () => {
    const r = room();
    r.peer.setLocalState({ user: { name: "A", color: "#ff8800" }, cursor: { anchor: r.at(6), head: r.at(6) } });
    r.relay();
    r.ytext.insert(0, ">> ");
    expect(remoteCursorsOf(r.me, r.ytext)[0]).toMatchObject({ anchor: 9, head: 9 });
  });

  it("normalises an untrusted colour and name", () => {
    const r = room();
    r.peer.setLocalState({ user: { name: "  ", color: "red;background:url(x)" }, cursor: { anchor: r.at(0), head: r.at(0) } });
    r.relay();
    const [c] = remoteCursorsOf(r.me, r.ytext);
    expect(c!.name).toBe("anonymous");
    expect(c!.color).toMatch(/^#[0-9a-f]{6}$/i);
  });
});
