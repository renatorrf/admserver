-- O vínculo principal continua compatível com o cadastro individual de veículos.
CREATE TABLE admtaxi.veiculo_motoristas_adicionais (
  empresa_id uuid NOT NULL,
  veiculo_id uuid NOT NULL,
  prestador_id uuid NOT NULL,
  PRIMARY KEY (empresa_id, veiculo_id, prestador_id),
  FOREIGN KEY (empresa_id, veiculo_id) REFERENCES admtaxi.veiculos (empresa_id, id) ON DELETE CASCADE,
  FOREIGN KEY (empresa_id, prestador_id) REFERENCES admtaxi.prestadores (empresa_id, id) ON DELETE CASCADE
);

CREATE VIEW admtaxi.veiculos_com_vinculos AS
SELECT v.*, ARRAY(
  SELECT v.prestador_id WHERE v.prestador_id IS NOT NULL
  UNION
  SELECT a.prestador_id FROM admtaxi.veiculo_motoristas_adicionais a
  WHERE a.empresa_id = v.empresa_id AND a.veiculo_id = v.id
) AS prestador_ids
FROM admtaxi.veiculos v;

CREATE UNIQUE INDEX corridas_veiculo_em_uso ON admtaxi.corridas (empresa_id, veiculo_id)
WHERE veiculo_id IS NOT NULL AND status IN ('ACEITA','EM_DESLOCAMENTO','AGUARDANDO_PASSAGEIRO','EM_CORRIDA');
