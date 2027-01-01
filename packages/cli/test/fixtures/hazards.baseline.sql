--
-- PostgreSQL database dump (hazards baseline)
--

CREATE SEQUENCE public.kept_seq
    AS bigint
    START WITH 1
    INCREMENT BY 1
    MINVALUE 1
    MAXVALUE 1000
    CACHE 1
    NO CYCLE;

CREATE TABLE public.rewrite (
    id integer NOT NULL,
    derived integer GENERATED ALWAYS AS (id + 1) STORED
);
