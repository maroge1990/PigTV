#!/usr/bin/env python3
"""The faults that prove area-only runs (Codex, 22 Dec), beside the 35 the hosted tests carry (/mnt/project-files/test-map/FAULTS.tsv).

  split-faults.py choose <checkout>            no Mac: each fault alone; the area selector must choose the test meant to catch it, on each device named
  split-faults.py plant <throwaway checkout> <device>   that device's at once (each in its own screen, so none hides another)
  split-faults.py only tvos|iphone|ipad        the -only-testing names for that device
"""
import importlib.util, json, os, subprocess, sys
sys.dont_write_bytecode = True
A = "PigKit/Sources/"
# (name, kind, file, the rule as it is, broken, {device: UI test that must fail}, unit test class that should fail too or None)
FAULTS = [
    ("player-core-teams", "local+cross Sport→player", A + "PlayerCore/TuningCardContent.swift",
     "sides: twoSides ? game.competitors.map {", "sides: !twoSides ? game.competitors.map {",
     {p: "PlayerTuningSportUITests/testAPlayFromSportTunesOnTheGame" for p in ("tvos", "iphone", "ipad")}, "PlayerTuningCardTests"),
    ("player-ui-row", "local", A + "PlayerUI/PlayerButtons.swift",
     "static let rowOrder: [PlayerButton] = [.playPause, .autoSkip,", "static let rowOrder: [PlayerButton] = [.autoSkip, .playPause,",
     {"tvos": "PlayerButtonsUITests/testSkipBreakAndGoToLiveJoinTheRow"}, "PlayerButtonsTests/testABreakStartingSelectsSkipBreak"),
    ("player-ui-bar", "local, touch", A + "PlayerUI/PlayerButtons.swift",
     "        case .startOver: return startOver\n", "        case .startOver: return \"Go to live\"\n", {}, "PlayerButtonsTests/testTheProgressBarsButtonsSayWhatTheyDo"),
    ("search-core-count", "local", A + "SearchCore/LibrarySearch.swift",
     "case .teams: teams.count\n", "case .teams: 0\n", {}, "LibrarySearchTests"),
    ("search-ui-pill", "local", A + "SearchUI/SearchTab.swift",
     '{ "\\(filter.title) · \\(count)" }', "{ filter.title }",
     {"tvos": "SearchTabUITests/testTypingShowsCountedPillsAndTeamsShowsOnlyTeams", "ipad": "IPadSearchUITests/testTypingShowsTheFivePillsWithCountsAndNoJumpTo"},
     None),
    ("guide-in-settings", "cross Guide→Settings→Guide", A + "GuideUI/GuideCategories.swift",
     '.accessibilityValue(category.hidden ? "Off" : "On")', '.accessibilityValue("On")',
     {"tvos": "GuideCategoriesUITests/testEditCategoriesHidesOneAndTheGuideFollows"}, None),
    ("record-over-list", "cross Sport list→Record→Sport list", A + "RecordingsUI/RecordPage.swift",
     ".onExitCommand(perform: screen == .main ? nil : { show(.main) })", ".onExitCommand(perform: { show(.main) })",
     {"tvos": "SportUpcomingUITests/testAPressOnASingleGameRecordsAndAHoldOpensTheMenu"}, None),
    ("record-page-touch", "cross iPad Upcoming→Record", A + "RecordingsUI/RecordPage.swift",
     '.accessibilityIdentifier("record.page")', '.accessibilityIdentifier("record.sheet")',
     {"ipad": "IPadSportUpcomingUITests/testRecordFromARowOpensOverUpcomingAndClosingItLeavesUpcomingOpen"}, None),
    ("guide-into-player", "cross Guide→player", A + "PlayerUI/PlayerShared.swift",
     'content.accessibilityIdentifier("tuning.card")', 'content.accessibilityIdentifier("tuning")',
     {"tvos": "OutsidePlayUITests/testAPlayLinkClosesAnOpenGuidePageAndThePlayerAppears"}, None),
]
DEVICES = ("tvos", "iphone", "ipad")


def text(root, f):
    with open(os.path.join(root, f), encoding="utf-8") as h:
        return h.read()


def choose(root):
    spec = importlib.util.spec_from_file_location("ti", os.path.join(root, "Tools", "test-impact.py"))
    ti = importlib.util.module_from_spec(spec); spec.loader.exec_module(ti)
    ti.ROOT = root
    table, problem = ti.load_areas(os.path.join(root, "Tools", "test-areas.json"))
    assert table, problem
    suites = ti.ui_suites(root); excluded = ti.plan_skipped_suites(suites, root=root)
    name_of = ti.area_name(table, ti.area_users(ti.package_sources(), table["uses"], table["shared"]))
    bad = 0
    for name, kind, f, old, new, ui, unit in FAULTS:
        n = text(root, f).count(old)
        r = ti.plan(name_of(f), ti.area_map(table), suites, excluded=excluded)
        for p in DEVICES:
            ok = p not in ui or (r[p]["mode"] == "selected" and ui[p].split("/")[0] in r[p]["run"] and ui[p].split("/")[1] in suites[ui[p].split("/")[0]]["tests"])
            bad += not ok
            if p in ui:
                print("%s\t%s\t%s\t%d of %d suites\t%s" % ("CHOSEN" if ok else "NOT CHOSEN", name, p, len(r[p]["run"]), len(ti.platform_suites(p, suites, excluded)), ui[p]))
        u = not unit or os.path.exists(os.path.join(root, "PigTVTests", unit.split("/")[0] + ".swift"))
        bad += n != 1 or not u
        if n != 1 or not u:
            print("BAD\t%s\t%d places\t%s" % (name, n, "" if u else "no " + unit))
    return bad


def plant(root, device):
    if subprocess.run(["git", "-C", root, "diff", "--quiet"]).returncode:
        sys.exit("plant: the checkout has changes; use a clean throwaway one")
    mine = [f for f in FAULTS if device in f[5] or not f[5]]
    for name, _, f, old, new, *_r in mine:
        t = text(root, f)
        assert t.count(old) == 1, name
        with open(os.path.join(root, f), "w", encoding="utf-8") as h:
            h.write(t.replace(old, new))
    print("%d planted" % len(mine))
    return 0


def results(bundle):
    data = json.loads(subprocess.check_output(["xcrun", "xcresulttool", "get", "test-results", "tests", "--path", bundle]))
    out = {}

    def visit(n, suite=""):
        if n.get("nodeType") == "Test Case":
            words = []

            def gather(x):
                if x.get("nodeType") == "Failure Message":
                    words.append(x.get("name", "").split("\n")[0][:220])
                for c in x.get("children", []):
                    gather(c)
            gather(n)
            out[suite + "/" + n["name"].replace("()", "")] = (n.get("result"), words)
            return
        for c in n.get("children", []):
            visit(c, n["name"] if n.get("nodeType") == "Test Suite" else suite)
    for n in data.get("testNodes", []):
        visit(n)
    return out


def report(device, clean, planted):
    """CAUGHT: passed on the clean code and failed with the fault in. The words are for a person to read: the intended assertion?"""
    a, b = results(clean), results(planted)
    for name, kind, f, old, new, ui, unit in FAULTS:
        if device not in ui and ui:
            continue
        for want in ([ui[device]] if device in ui else []) + ([unit if "/" in unit else unit + "/"] if unit else []):
            hit = [t for t in b if (t == want if not want.endswith("/") else t.startswith(want)) and b[t][0] == "Failed" and a.get(t, ("",))[0] == "Passed"]
            seen = {t: (a.get(t, ("absent",))[0], b.get(t, ("absent",))[0]) for t in ([want] if not want.endswith("/") else [])}
            print("%s\t%s\t%s\t%s" % ("CAUGHT" if hit else "MISSED", name, want, "; ".join("%s: %s" % (t, (b[t][1] or [""])[0]) for t in hit[:3]) or seen))
    for t, (r, w) in sorted(a.items()):
        if r == "Failed":
            print("FAILS ON CLEAN\t%s\t%s" % (t, w[:1]))
    return 0


if __name__ == "__main__":
    if sys.argv[1] == "only":
        print(" ".join("-only-testing:PigTVUITests/" + f[5][sys.argv[2]] for f in FAULTS if sys.argv[2] in f[5])
              + "".join(" -only-testing:PigTVTests/" + u for u in sorted({f[6] for f in FAULTS if f[6]})))
    elif sys.argv[1] == "report":
        sys.exit(report(*sys.argv[2:5]))
    else:
        root = os.path.abspath(sys.argv[2])
        sys.exit(1 if (choose(root) if sys.argv[1] == "choose" else plant(root, sys.argv[3])) else 0)
