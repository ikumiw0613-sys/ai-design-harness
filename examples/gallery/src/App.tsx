import { useEffect, useRef, useState } from "react";
import { tags, works, type Work } from "./data";
import "./styles.css";

export default function App() {
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState("All");
  const [selected, setSelected] = useState<Work | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const previousWorkId = useRef<string | null>(null);

  useEffect(() => {
    if (selected) detailHeading.current?.focus();
    else if (previousWorkId.current) {
      document.getElementById(`work-${previousWorkId.current}`)?.focus();
      previousWorkId.current = null;
    }
  }, [selected]);

  const search = query.trim().toLowerCase();
  const filtered = works.filter((work) => {
    const matchesSearch = [work.title, work.creator, work.description, work.category, ...work.tags]
      .some((value) => value.toLowerCase().includes(search));
    return matchesSearch && (tag === "All" || work.tags.includes(tag));
  });
  const clear = () => { setQuery(""); setTag("All"); };

  function showDetails(work: Work) {
    previousWorkId.current = work.id;
    setSelected(work);
  }

  function closeDetails() {
    setSelected(null);
  }

  return (
    <>
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="site-header">
        <div className="header-inner">
          <a className="brand" href="./" aria-label="Creative Gallery home"><span className="brand-mark" aria-hidden="true">✳</span> Creative Gallery</a>
          <span className="header-note">A collection of creative work</span>
        </div>
      </header>
      <main id="main" className="container">
        {selected ? (
          <section className="detail" aria-labelledby="detail-title">
            <button className="back-button" type="button" onClick={closeDetails}><span aria-hidden="true">← </span>Back to gallery</button>
            <div className="detail-layout">
              <img className="detail-image" src={selected.image} alt={`Artwork for ${selected.title}`} />
              <div className="detail-copy">
                <p className="eyebrow">{selected.category} <span aria-hidden="true">/</span> Project {selected.id}</p>
                <h1 id="detail-title" ref={detailHeading} tabIndex={-1}>{selected.title}</h1>
                <p className="detail-creator">By {selected.creator}</p>
                <p className="detail-description">{selected.description}</p>
                <h2 className="detail-label">Tags</h2>
                <ul className="tag-list">{selected.tags.map((item) => <li key={item}>{item}</li>)}</ul>
              </div>
            </div>
          </section>
        ) : (
          <>
            <section className="intro" aria-labelledby="page-title">
              <p className="eyebrow">A little inspiration, collected</p>
              <h1 id="page-title">Made to be seen.</h1>
              <p>Explore a collection of ideas, experiments, and thoughtful work from independent creatives.</p>
            </section>
            <section className="gallery" aria-labelledby="gallery-title">
              <div className="section-heading">
                <div><p className="eyebrow">The collection</p><h2 id="gallery-title">Explore the work</h2></div>
                <label className="search-label" htmlFor="search">Search projects
                  <span className="search-box"><span aria-hidden="true">⌕</span><input id="search" type="search" placeholder="Search projects or creators" value={query} onChange={(event) => setQuery(event.target.value)} /></span>
                </label>
              </div>
              <div className="filter-row" role="group" aria-label="Filter by tag">
                <span className="filter-label">Filter by</span>
                {["All", ...tags].map((item) => <button key={item} type="button" className={tag === item ? "filter active" : "filter"} aria-pressed={tag === item} onClick={() => setTag(item)}>{item}</button>)}
              </div>
              <div className="results-bar"><p aria-live="polite">{filtered.length} {filtered.length === 1 ? "project" : "projects"}</p>{(query || tag !== "All") && <button type="button" className="clear-button" onClick={clear}>Clear filters</button>}</div>
              {filtered.length ? (
                <div className="work-grid">
                  {filtered.map((work) => (
                    <article className="work-card" key={work.id}>
                      <button id={`work-${work.id}`} className="work-button" type="button" onClick={() => showDetails(work)} aria-label={`View ${work.title} by ${work.creator}`}>
                        <img src={work.image} alt="" loading="lazy" />
                        <span className="card-category">{work.category}</span>
                        <span className="card-title">{work.title}<span className="card-arrow" aria-hidden="true">↗</span></span>
                        <span className="card-creator">{work.creator}</span>
                      </button>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty-state"><h3>No projects found</h3><p>Try a different search or clear your filters to see the full collection.</p><button type="button" className="outline-button" onClick={clear}>Clear filters</button></div>
              )}
            </section>
          </>
        )}
      </main>
      <footer className="site-footer"><div><strong>Creative Gallery</strong><span>A place for good ideas.</span></div><p>Made for the curious.</p></footer>
    </>
  );
}
