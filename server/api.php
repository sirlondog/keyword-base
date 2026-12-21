<?php
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

$config = require __DIR__ . '/config.php';
$token = $_SERVER['HTTP_X_TOKEN'] ?? ($_GET['token'] ?? '');
if (!is_string($token) || $config['password'] === '' || !hash_equals($config['password'], $token)) {
    http_response_code(401);
    echo json_encode(['error' => 'Неверный пароль']);
    exit;
}

$dataDir = __DIR__ . '/data';
$file = $dataDir . '/keywords.json';
if (!is_dir($dataDir)) mkdir($dataDir, 0755, true);

$lock = fopen($dataDir . '/.lock', 'c');
flock($lock, LOCK_EX);

$current = is_file($file) ? file_get_contents($file) : null;
$version = $current === null ? null : sha1($current);
$action = $_GET['action'] ?? '';

if ($action === 'read') {
    echo json_encode(['data' => $current === null ? null : json_decode($current, true), 'version' => $version], JSON_UNESCAPED_UNICODE);
} elseif ($action === 'write') {
    $body = json_decode(file_get_contents('php://input'), true);
    if (!is_array($body) || !isset($body['data']) || !is_array($body['data'])) {
        http_response_code(400);
        echo json_encode(['error' => 'Пустые данные']);
    } elseif (($body['base'] ?? null) !== $version) {
        http_response_code(409);
        echo json_encode(['error' => 'Данные изменены в другом окне, обновите страницу', 'version' => $version]);
    } else {
        $json = json_encode($body['data'], JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT);
        if ($current !== null) copy($file, $dataDir . '/keywords.bak.json');
        $tmp = $file . '.tmp';
        if (file_put_contents($tmp, $json) === false || !rename($tmp, $file)) {
            http_response_code(500);
            echo json_encode(['error' => 'Не удалось записать файл на сервере']);
        } else {
            echo json_encode(['version' => sha1($json)]);
        }
    }
} else {
    http_response_code(400);
    echo json_encode(['error' => 'Неизвестное действие']);
}

flock($lock, LOCK_UN);
fclose($lock);
