import { useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { AppDispatch } from './store.js';
import { added, removed, selectTodos, toggled } from './todosSlice.js';

export function App() {
  const [title, setTitle] = useState('');
  const dispatch = useDispatch<AppDispatch>();
  const todos = useSelector(selectTodos);
  return (
    <main>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          dispatch(added(title));
          setTitle('');
        }}
      >
        <input value={title} onChange={(e) => setTitle(e.target.value)} />
      </form>
      <ul>
        {todos.map((todo) => (
          <li key={todo.id}>
            <input type="checkbox" checked={todo.done} onChange={() => dispatch(toggled(todo))} />
            {todo.title}
            <button onClick={() => dispatch(removed(todo.id))}>Delete</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
