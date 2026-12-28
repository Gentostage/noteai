CREATE TABLE app.restorations (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
