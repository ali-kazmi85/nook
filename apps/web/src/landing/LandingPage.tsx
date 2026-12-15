import { BoardPreview } from './BoardPreview';
import { JoinForm } from './JoinForm';
import styles from './LandingPage.module.css';

function Logo() {
  return (
    <svg className={styles.logo} viewBox="0 0 24 24" aria-hidden="true">
      <path className={styles.logoHouse} d="M12 2.5 22 10v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V10Z" />
      <circle className={styles.logoDot} cx="12" cy="14" r="2.5" />
    </svg>
  );
}

export function LandingPage() {
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <a className={styles.brand} href="/">
          <Logo />
          <span className={styles.wordmark}>nook</span>
        </a>
        <nav className={styles.nav} aria-label="About nook">
          <a href="#how-it-works">How it works</a>
          <a href="#open-boards">About open boards</a>
        </nav>
      </header>

      <main>
        <section className={styles.hero} aria-labelledby="landing-title">
          <div className={styles.intro}>
            <p className={styles.chip}>A shared whiteboard. No sign-up.</p>
            <h1 id="landing-title" className={styles.title}>
              <span>One name.</span> <span>One space.</span> <span>Everyone together.</span>
            </h1>
            <p className={styles.lede}>
              Type a board name to open it. Share the same name and your people land right beside
              you, cursors and all.
            </p>
            <JoinForm />
          </div>
          <div className={styles.preview}>
            <BoardPreview />
          </div>
        </section>

        <section id="how-it-works" className={styles.info} aria-labelledby="how-title">
          <h2 id="how-title" className={styles.infoTitle}>
            How it works
          </h2>
          <ol className={styles.steps}>
            <li>
              <strong>Pick a name.</strong> Type any board name. If nobody has used it yet, a fresh
              board is made for you.
            </li>
            <li>
              <strong>Share it.</strong> Tell your people the name, or send them the link. Capitals
              and extra spaces don’t matter.
            </li>
            <li>
              <strong>Work together.</strong> Sketch, add notes and see everyone’s cursor move in
              real time. Changes save as you go.
            </li>
          </ol>
        </section>

        <section id="open-boards" className={styles.info} aria-labelledby="open-title">
          <h2 id="open-title" className={styles.infoTitle}>
            About open boards
          </h2>
          <p className={styles.infoText}>
            nook has no accounts and no passwords. A board’s name is its address, so anyone who
            knows or guesses the name can open the board, see everything on it and edit it. For
            private work, pick a long name that would be hard to guess, and share it only with the
            people you mean to invite.
          </p>
        </section>
      </main>
    </div>
  );
}
