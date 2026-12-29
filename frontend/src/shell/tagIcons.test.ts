import { describe, expect, it } from "vitest";
import { knownTagIcon, PLAIN_TAG_ICON, TAG_ICONS, tagIcon } from "./tagIcons";

describe("tagIcons", () => {
  it("offers spec D16's twelve Material names, in its order", () => {
    expect(TAG_ICONS.map((each) => each.name)).toEqual([
      "bug_report",
      "star",
      "assignment",
      "edit",
      "new_releases",
      "task_alt",
      "person",
      "flag",
      "code",
      "trending_up",
      "auto_awesome",
      "label",
    ]);
  });

  it("draws each with its own line icon, and names it for the drawer", () => {
    expect(Object.fromEntries(TAG_ICONS.map((each) => [each.name, each.icon]))).toEqual({
      bug_report: "bug",
      star: "star",
      assignment: "assignment",
      edit: "edit",
      new_releases: "newReleases",
      task_alt: "task",
      person: "person",
      flag: "flag",
      code: "code",
      trending_up: "trendingUp",
      auto_awesome: "autoAwesome",
      label: "tag",
    });
    expect(new Set(TAG_ICONS.map((each) => each.icon)).size).toBe(TAG_ICONS.length);
    const labels = TAG_ICONS.map((each) => each.label);
    expect(labels.every((label) => label.trim() !== "")).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("gives a tag saved with one of the set its icon", () => {
    expect(tagIcon("bug_report")).toBe("bug");
    expect(tagIcon("new_releases")).toBe("newReleases");
    expect(tagIcon("label")).toBe("tag");
    expect(knownTagIcon("task_alt")).toMatchObject({ name: "task_alt", icon: "task" });
  });

  it("covers the shipped tags' icons (config/devops_tags.yml.template)", () => {
    for (const name of ["bug_report", "star", "assignment", "edit", "new_releases"]) {
      expect(knownTagIcon(name)?.name).toBe(name);
    }
  });

  it("shows any other name, or none, as the plain tag, and says it is not one of the set", () => {
    expect(PLAIN_TAG_ICON).toBe("label");
    for (const name of ["sprint", "Bug_Report", " star", "", null, undefined]) {
      expect(tagIcon(name)).toBe("tag");
      expect(knownTagIcon(name)).toBeUndefined();
    }
  });
});
