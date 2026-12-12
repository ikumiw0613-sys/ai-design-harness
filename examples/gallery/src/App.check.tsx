import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import App from "./App";

afterEach(cleanup);

describe("Creative Gallery", () => {
  it("displays the fixed collection of twelve projects", () => {
    render(<App />);
    expect(screen.getByText("12 projects")).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(12);
    expect(screen.getByRole("button", { name: "View Quiet Shapes by Mika Sato" })).toBeTruthy();
  });

  it("searches case-insensitively across project information", () => {
    render(<App />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "mIkA" } });
    expect(screen.getByText("1 project")).toBeTruthy();
    expect(screen.getByRole("button", { name: "View Quiet Shapes by Mika Sato" })).toBeTruthy();
  });

  it("filters by tag", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Print" }));
    expect(screen.getByText("3 projects")).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Print" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("combines search and tag filters", () => {
    render(<App />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "editorial" } });
    fireEvent.click(screen.getByRole("button", { name: "Print" }));
    expect(screen.getByText("2 projects")).toBeTruthy();
    expect(screen.getByRole("button", { name: "View The Slow Edit by Lena Ortiz" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "View Between Lines by Ada Wells" })).toBeTruthy();
  });

  it("opens details and returns to the gallery", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "View Quiet Shapes by Mika Sato" }));
    const detail = screen.getByRole("region", { name: "Quiet Shapes" });
    expect(within(detail).getByText("By Mika Sato")).toBeTruthy();
    expect(within(detail).getByText(/A study of balance/)).toBeTruthy();
    expect(document.activeElement).toBe(within(detail).getByRole("heading", { name: "Quiet Shapes" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to gallery" }));
    expect(screen.getByText("12 projects")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "View Quiet Shapes by Mika Sato" }));
  });

  it("shows an empty state when nothing matches", () => {
    render(<App />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "not-a-project" } });
    expect(screen.getByText("0 projects")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "No projects found" })).toBeTruthy();
  });

  it("clears both search and tag filters", () => {
    render(<App />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzzz" } });
    fireEvent.click(screen.getByRole("button", { name: "Print" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0]);
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("12 projects")).toBeTruthy();
  });
});
