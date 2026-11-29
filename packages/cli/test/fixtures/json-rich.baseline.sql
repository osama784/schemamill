CREATE TABLE public.widgets (
    id integer NOT NULL,
    label text,
    derived integer GENERATED ALWAYS AS (id + 1) STORED,
    CONSTRAINT widgets_pkey PRIMARY KEY (id)
) WITH (fillfactor = 70);

CREATE TABLE public.retired (
    id integer NOT NULL
);

CREATE VIEW public.widget_names AS SELECT id,label FROM public.widgets;

COMMENT ON TABLE public.widgets IS 'old label';
