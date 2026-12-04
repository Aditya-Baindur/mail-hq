import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';

// Exercise React's actual controlled-input tracking from an isolated extension
// world, including validators that require focus and commit on blur. This is a
// local regression fixture, not a reproduction of any site's private code.
function Form() {
  const [values, setValues] = useState({ username: '', password: '', confirmation: '' });
  const [focused, setFocused] = useState({});
  const [valid, setValid] = useState({});
  const [submitted, setSubmitted] = useState(false);
  const fields = Object.keys(values);
  const ready = fields.every((name) => valid[name]) && values.password === values.confirmation;
  return (
    <form
      {...(location.pathname === '/validation'
        ? { method: 'post', action: '/validation' }
        : {})}
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted(ready);
      }}
    >
      {fields.map((name) => (
        <label key={name}>
          {name}
          <input
            name={name}
            type={name === 'username' ? 'text' : 'password'}
            autoComplete={name === 'username' ? 'username' : 'new-password'}
            value={values[name]}
            onFocus={() => setFocused((previous) => ({ ...previous, [name]: true }))}
            onChange={(event) =>
              setValues((previous) => ({ ...previous, [name]: event.target.value }))
            }
            onBlur={() =>
              setValid((previous) => ({
                ...previous,
                [name]: focused[name] && values[name].length > 0,
              }))
            }
            aria-invalid={!valid[name]}
          />
          {!valid[name] && <span role="alert">Required</span>}
        </label>
      ))}
      <button disabled={!ready}>Submit fixture</button>
      <output data-ready={ready} data-submitted={submitted} />
    </form>
  );
}

createRoot(document.querySelector('#root')).render(<Form />);
