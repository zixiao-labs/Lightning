// Snapshot of playground/basic, including its intentional failure.
const files = {
  "failing": [
    {
      "name": "this one fails on purpose",
      "state": "fail"
    },
    {
      "name": "this one passes",
      "state": "pass"
    }
  ],
  "math": [
    {
      "name": "top-level await runs before tests",
      "state": "pass"
    },
    {
      "name": "adds primitives",
      "state": "pass"
    },
    {
      "name": "adds vectors (deep equal)",
      "state": "pass"
    },
    {
      "name": "not.toBe",
      "state": "pass"
    },
    {
      "name": "first",
      "state": "pass"
    },
    {
      "name": "second sees prior after()",
      "state": "pass"
    },
    {
      "name": "skipped test",
      "state": "skip"
    },
    {
      "name": "implement subtraction",
      "state": "todo"
    },
    {
      "name": "equals the expected sum",
      "state": "pass"
    },
    {
      "name": "equals the expected sum",
      "state": "pass"
    }
  ],
  "strings": [
    {
      "name": "toBeTruthy / toBeFalsy",
      "state": "pass"
    },
    {
      "name": "toThrow with message match",
      "state": "pass"
    },
    {
      "name": "not.toThrow",
      "state": "pass"
    },
    {
      "name": "deep arrays",
      "state": "pass"
    }
  ]
};
document.querySelector('#swap').addEventListener('click', () => {
  for (const panel of document.querySelectorAll('[data-theme]')) panel.dataset.theme = panel.dataset.theme === 'light' ? 'dark' : 'light';
});

const outcomes = {
  pass: ['✓', 'Passed'], fail: ['×', 'Failed'], skip: ['–', 'Skipped'], todo: ['○', 'Todo']
};
const fileButtons = document.querySelectorAll('[data-file]');
function showFile(key) {
  const results = document.querySelector('#results');
  const path = document.createElement('div');
  path.className = 'path';
  path.textContent = 'playground/basic/';
  const title = document.createElement('h3');
  title.textContent = key + '.test.ts';
  results.replaceChildren(path, title);
  for (const test of files[key]) {
    const row = document.createElement('div');
    row.className = 'test-row';
    const status = document.createElement('em');
    status.className = test.state;
    status.textContent = outcomes[test.state][0];
    status.setAttribute('role', 'img');
    status.setAttribute('aria-label', outcomes[test.state][1]);
    row.append(status, test.name);
    results.append(row);
    if (test.state === 'fail') {
      const diff = document.createElement('div');
      diff.className = 'diff';
      diff.innerHTML = '<span class="pass">− expected &nbsp;fast: false</span><span class="fail">+ received &nbsp;fast: true</span>';
      results.append(diff);
    }
  }
  for (const button of fileButtons) button.setAttribute('aria-pressed', String(button.dataset.file === key));
}
for (const button of fileButtons) button.addEventListener('click', () => showFile(button.dataset.file));
showFile('failing');
