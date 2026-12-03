export const cabinetStyles = `
body {
  overflow-wrap: anywhere;
}

.ui-icon {
  display: inline-block;
  vertical-align: middle;
  flex: none;
}

.topbar :focus-visible,.overview-focus :focus-visible {
  outline-color: var(--cyan);
}

.account-panel :focus-visible {
  outline-color: var(--teal);
}

main {
  min-height: calc(100vh - 138px);
}

.cabinet-heading {
  align-items: center;
  margin: 0 0 23px;
}

.cabinet-heading h1 {
  letter-spacing: -.025em;
  margin: 0;
  text-wrap: balance;
  overflow-wrap: anywhere;
}

.cabinet-heading h1+.lead {
  margin-top: 7px;
}

.cabinet-heading .button {
  flex: none;
}

.overview-focus,.login.overview-focus {
  background: var(--dark);
  border-color: var(--dark);
  color: white;
}

.overview-focus p {
  color: #d1dddd;
  max-width: 58ch;
}

.overview-focus .button {
  margin: 5px 0 2px;
}

.overview-learning { margin-top: 18px; }

.login.overview-focus {
  padding: clamp(24px,4vw,48px);
  max-width: 760px;
  margin: clamp(12px,5vw,64px) auto;
}

.login h1 { text-wrap: balance; }
.login-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; margin-top: 24px; }
.login-options:has(> :only-child) { grid-template-columns: minmax(0, 320px); }
.login-options .button { width: 100%; padding-inline: 10px; }
.login-options p { margin: 8px 0 0; font-size: 13px; color: #acacb5; }
@media (max-width: 700px) { .login-options { grid-template-columns: minmax(0, 1fr); } }

.footer-inner {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding-top: 15px;
  border-top: 1px solid var(--line);
}

@media (max-width: 700px) {
  .cabinet-heading {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    flex-direction: column;
  }
  .footer-inner {
    flex-direction: column;
    gap: 4px;
  }
}
`;
