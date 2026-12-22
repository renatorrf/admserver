DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM admtaxi.veiculo_motoristas_adicionais) THEN
    RAISE EXCEPTION 'Remova os vínculos adicionais antes de reverter a migração.';
  END IF;
END $$;
DROP INDEX admtaxi.corridas_veiculo_em_uso;
DROP VIEW admtaxi.veiculos_com_vinculos;
DROP TABLE admtaxi.veiculo_motoristas_adicionais;
